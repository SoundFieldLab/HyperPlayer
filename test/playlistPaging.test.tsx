/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Song } from '../src/services/musicApi'
import { getPlaylistTrackPage } from '../src/services/playlistService'
import { PLAYLIST_SESSION_RESET_EVENT, usePlaylistPaging } from '../src/hooks/usePlaylistPaging'

function track(id: number, name = `Track ${id}`) {
  return {
    id,
    name,
    ar: [{ id: `artist-${id}`, name: 'Artist' }],
    al: { id: `album-${id}`, name: 'Album', picUrl: '' },
    dt: 120_000,
  }
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('playlist paging contract', () => {
  it('requests a real offset/limit page and preserves stable order', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      playlist: {
        id: 'pl-1',
        trackCount: 6,
        tracks: [track(5), track(6)],
      },
      offset: 4,
      limit: 2,
      nextOffset: 6,
      more: false,
    }))
    vi.stubGlobal('fetch', fetchMock)

    const page = await getPlaylistTrackPage('pl-1', 'netease', 4, 2)

    expect(String(fetchMock.mock.calls[0][0])).toContain('offset=4')
    expect(String(fetchMock.mock.calls[0][0])).toContain('limit=2')
    expect(page.songs.map(song => song.id)).toEqual([5, 6])
    expect(page.nextOffset).toBe(6)
    expect(page.more).toBe(false)
  })

  it('surfaces a page that claims more data without advancing its cursor', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      playlist: { id: 'pl-stalled', trackCount: 100, tracks: [track(1)] },
      offset: 0,
      limit: 1,
      nextOffset: 0,
      more: true,
    })))

    await expect(getPlaylistTrackPage('pl-stalled', 'netease', 0, 50))
      .rejects.toThrow('歌单分页页码未前进')
  })

  it('locates a song outside the first page, skips duplicates and reaches the explicit end', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      return jsonResponse(offset === 0
        ? {
            playlist: { id: 'pl-2', trackCount: 3, tracks: [track(1), track(2)] },
            offset: 0,
            limit: 2,
            nextOffset: 2,
            more: true,
          }
        : {
            playlist: { id: 'pl-2', trackCount: 3, tracks: [track(2), track(3)] },
            offset: 2,
            limit: 2,
            nextOffset: 4,
            more: false,
          })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-2', 'netease')
    })
    await act(async () => {
      await result.current.locateSong({
        id: 3,
        name: 'Track 3',
        artists: [],
        album: { name: 'Album', picUrl: '' },
        duration: 120_000,
        platform: 'netease',
      })
    })

    await waitFor(() => expect(result.current.songs.map(song => song.id)).toEqual([1, 2, 3]))
    expect(result.current.hasMore).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('loads the complete queue from the current page and deduplicates it', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      return jsonResponse(offset === 0
        ? {
            playlist: { id: 'pl-3', trackCount: 4, tracks: [track(1), track(2)] },
            offset: 0,
            limit: 2,
            nextOffset: 2,
            more: true,
          }
        : {
            playlist: { id: 'pl-3', trackCount: 4, tracks: [track(2), track(3), track(4)] },
            offset: 2,
            limit: 2,
            nextOffset: 5,
            more: false,
          })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-3', 'netease')
    })
    let completeSongs: Awaited<ReturnType<typeof result.current.loadAll>> = []
    await act(async () => {
      completeSongs = await result.current.loadAll()
    })

    expect(completeSongs.map(song => song.id)).toEqual([1, 2, 3, 4])
    expect(result.current.songs.map(song => song.id)).toEqual([1, 2, 3, 4])
    expect(fetchMock.mock.calls.map(call => new URL(String(call[0])).searchParams.get('offset'))).toEqual(['0', '2'])
  })

  it('rejects an in-progress complete load when the user cancels it', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.searchParams.get('offset') === '0') {
        return Promise.resolve(jsonResponse({
          playlist: { id: 'pl-cancel', trackCount: 100, tracks: [track(1)] },
          offset: 0,
          limit: 50,
          nextOffset: 50,
          more: true,
        }))
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(50))
    await act(async () => {
      await result.current.open('pl-cancel', 'netease')
    })
    let loading: Promise<unknown> = Promise.resolve([])
    act(() => {
      loading = result.current.loadAll()
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    act(() => result.current.cancelAll())
    await expect(loading).rejects.toMatchObject({ name: 'AbortError' })
    expect(result.current.loadingAll).toBe(false)
  })

  it('rejects an empty page when the playlist still reports remaining songs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      playlist: { id: 'pl-empty', trackCount: 100, tracks: [] },
      offset: 0,
      limit: 50,
      nextOffset: 0,
      more: false,
    })))

    await expect(getPlaylistTrackPage('pl-empty', 'netease', 0, 50))
      .rejects.toThrow('歌单分页返回空页')
  })

  it('keeps a failed empty page retriable instead of marking the playlist complete', async () => {
    let pageTwoAttempts = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      if (offset === 0) {
        return jsonResponse({
          playlist: { id: 'pl-retry', trackCount: 4, tracks: [track(1), track(2)] },
          offset: 0,
          limit: 2,
          nextOffset: 2,
          more: true,
        })
      }
      pageTwoAttempts += 1
      return jsonResponse(pageTwoAttempts === 1
        ? {
            playlist: { id: 'pl-retry', trackCount: 4, tracks: [] },
            offset: 2,
            limit: 2,
            nextOffset: 2,
            more: false,
          }
        : {
            playlist: { id: 'pl-retry', trackCount: 4, tracks: [track(3), track(4)] },
            offset: 2,
            limit: 2,
            nextOffset: 4,
            more: false,
          })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-retry', 'netease')
    })
    await act(async () => {
      await result.current.loadMore()
    })

    expect(result.current.songs.map(song => song.id)).toEqual([1, 2])
    expect(result.current.hasMore).toBe(true)
    expect(result.current.moreError).toContain('歌单分页返回空页')

    await act(async () => {
      await result.current.retryMore()
    })

    expect(result.current.songs.map(song => song.id)).toEqual([1, 2, 3, 4])
    expect(result.current.hasMore).toBe(false)
    expect(result.current.moreError).toBe('')
  })

  it('coalesces concurrent load-more triggers into one page request', async () => {
    let resolvePageTwo: ((response: Response) => void) | null = null
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      if (offset === 0) {
        return Promise.resolve(jsonResponse({
          playlist: { id: 'pl-single-flight', trackCount: 4, tracks: [track(1), track(2)] },
          offset: 0,
          limit: 2,
          nextOffset: 2,
          more: true,
        }))
      }
      return new Promise<Response>(resolve => {
        resolvePageTwo = resolve
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-single-flight', 'netease')
    })
    let firstLoad: Promise<Song[]> | null = null
    act(() => {
      firstLoad = result.current.loadMore()
      void result.current.loadMore()
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(resolvePageTwo).not.toBeNull()
    act(() => {
      resolvePageTwo?.(jsonResponse({
        playlist: { id: 'pl-single-flight', trackCount: 4, tracks: [track(3), track(4)] },
        offset: 2,
        limit: 2,
        nextOffset: 4,
        more: false,
      }))
    })
    await act(async () => {
      if (firstLoad) await firstLoad
    })

    expect(result.current.songs.map(song => song.id)).toEqual([1, 2, 3, 4])
  })

  it('prepares a full queue before selecting a song beyond the initial page', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      return jsonResponse(offset === 0
        ? {
            playlist: { id: 'pl-select', trackCount: 4, tracks: [track(1), track(2)] },
            offset: 0,
            limit: 2,
            nextOffset: 2,
            more: true,
          }
        : {
            playlist: { id: 'pl-select', trackCount: 4, tracks: [track(3), track(4)] },
            offset: 2,
            limit: 2,
            nextOffset: 4,
            more: false,
          })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-select', 'netease')
    })
    let prepared: { song: Song; songs: Song[] } | null = null
    await act(async () => {
      prepared = await result.current.prepareSong({
        id: 3,
        name: 'Track 3',
        artists: [],
        album: { name: 'Album', picUrl: '' },
        duration: 120_000,
        platform: 'netease',
      })
    })

    expect(prepared?.song.id).toBe(3)
    expect(prepared?.songs.map(song => song.id)).toEqual([1, 2, 3, 4])
    expect(result.current.hasMore).toBe(false)
  })

  it('moves the page cursor back when removing a loaded song', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const offset = Number(url.searchParams.get('offset'))
      return jsonResponse(offset === 0
        ? {
            playlist: { id: 'pl-remove', trackCount: 4, tracks: [track(1), track(2)] },
            offset: 0,
            limit: 2,
            nextOffset: 2,
            more: true,
          }
        : {
            playlist: { id: 'pl-remove', trackCount: 4, tracks: [track(2), track(3), track(4)] },
            offset: 1,
            limit: 3,
            nextOffset: 4,
            more: false,
          })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-remove', 'netease')
    })
    act(() => {
      result.current.removeSong({ id: 1, name: 'Track 1', artists: [], album: { name: '', picUrl: '' }, duration: 0, platform: 'netease' })
    })
    await act(async () => {
      await result.current.loadMore()
    })

    expect(fetchMock.mock.calls.map(call => new URL(String(call[0])).searchParams.get('offset'))).toEqual(['0', '1'])
    expect(result.current.songs.map(song => song.id)).toEqual([2, 3, 4])
  })

  it('clears a pending load-more state when switching to another playlist', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const id = url.searchParams.get('id')
      const offset = Number(url.searchParams.get('offset'))
      if (id === 'pl-a' && offset === 0) {
        return Promise.resolve(jsonResponse({
          playlist: { id: 'pl-a', trackCount: 100, tracks: [track(1), track(2)] },
          offset: 0,
          limit: 2,
          nextOffset: 2,
          more: true,
        }))
      }
      if (id === 'pl-a') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
      return Promise.resolve(jsonResponse({
        playlist: { id: 'pl-b', trackCount: 1, tracks: [track(10)] },
        offset: 0,
        limit: 2,
        nextOffset: 1,
        more: false,
      }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-a', 'netease')
    })
    let pendingLoadMore: Promise<Song[]> | null = null
    act(() => {
      pendingLoadMore = result.current.loadMore()
    })
    await waitFor(() => expect(result.current.loadingMore).toBe(true))

    await act(async () => {
      await result.current.open('pl-b', 'netease')
    })

    expect(result.current.loadingMore).toBe(false)
    if (pendingLoadMore) await act(async () => { await pendingLoadMore })
  })

  it('clears a pending complete-load state when switching to another playlist', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const id = url.searchParams.get('id')
      const offset = Number(url.searchParams.get('offset'))
      if (id === 'pl-a' && offset === 0) {
        return Promise.resolve(jsonResponse({
          playlist: { id: 'pl-a', trackCount: 100, tracks: [track(1), track(2)] },
          offset: 0,
          limit: 2,
          nextOffset: 2,
          more: true,
        }))
      }
      if (id === 'pl-a') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          }, { once: true })
        })
      }
      return Promise.resolve(jsonResponse({
        playlist: { id: 'pl-b', trackCount: 1, tracks: [track(10)] },
        offset: 0,
        limit: 2,
        nextOffset: 1,
        more: false,
      }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result } = renderHook(() => usePlaylistPaging(2))
    await act(async () => {
      await result.current.open('pl-a', 'netease')
    })
    let pendingLoadAll: Promise<Song[]> | null = null
    let loadAllError: unknown = null
    act(() => {
      pendingLoadAll = result.current.loadAll().catch((error: unknown) => {
        loadAllError = error
        return []
      })
    })
    await waitFor(() => expect(result.current.loadingAll).toBe(true))

    await act(async () => {
      await result.current.open('pl-b', 'netease')
    })

    expect(result.current.loadingAll).toBe(false)
    if (pendingLoadAll) {
      await act(async () => {
        await pendingLoadAll
      })
    }
    expect(loadAllError).toMatchObject({ name: 'AbortError' })
  })

  it('resets the shared session when the account changes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      playlist: { id: 'pl-auth', trackCount: 1, tracks: [track(1)] },
      offset: 0,
      limit: 50,
      nextOffset: 1,
      more: false,
    })))
    const onReset = vi.fn()
    window.addEventListener(PLAYLIST_SESSION_RESET_EVENT, onReset)

    const { result } = renderHook(() => usePlaylistPaging(50))
    await act(async () => {
      await result.current.open('pl-auth', 'netease')
    })
    act(() => {
      window.dispatchEvent(new CustomEvent('hyperplayer-auth-changed', { detail: { platform: 'netease' } }))
    })

    expect(result.current.songs).toEqual([])
    expect(result.current.playlist).toBeNull()
    expect(onReset).toHaveBeenCalledOnce()
    window.removeEventListener(PLAYLIST_SESSION_RESET_EVENT, onReset)
  })
})
