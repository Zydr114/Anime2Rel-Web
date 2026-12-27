import { afterEach, describe, expect, it } from 'vitest'
import { useDepth } from '@/state/depth'
import { useLighting } from '@/state/lighting'
import { useApp } from '@/state/store'
import { waitForExport } from './exporter'

const asset = { id: 'bg', name: 'bg', width: 80, height: 60, sourceWidth: 80, sourceHeight: 60, hasTransparency: false }

afterEach(() => {
  useApp.getState().resetDocument()
  useDepth.getState().resetJobs()
  useLighting.setState({ analyses: {} })
})

describe('导出同步', () => {
  it('等待当前素材的深度、照明和拖动结束，不等待其它素材或失败的任务', async () => {
    useApp.getState().setBackground(asset)
    useApp.getState().setCharacter({ ...asset, id: 'char' })
    useApp.getState().beginGesture()
    useDepth.getState().setJob('old', { state: 'running' })
    useDepth.getState().setJob('char', { state: 'queued' })
    let ready = false
    const waiting = waitForExport(new AbortController().signal).then(() => { ready = true })
    useApp.getState().endGesture()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ready).toBe(false)
    useLighting.getState().setAnalysis('bg', { state: 'running' })
    useDepth.getState().setJob('char', { state: 'error', message: 'failed' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ready).toBe(false)
    useLighting.getState().setAnalysis('bg', { state: 'error', message: 'failed' })
    await waiting
    expect(ready).toBe(true)
  })

  it('场景任务进行中可随时取消，下一次导出不受干扰', async () => {
    useApp.getState().beginGesture()
    const controller = new AbortController()
    const waiting = waitForExport(controller.signal)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    useApp.getState().endGesture()
    await expect(waitForExport(new AbortController().signal)).resolves.toBeUndefined()
    await expect(waitForExport(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
