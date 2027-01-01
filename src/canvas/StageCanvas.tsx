/**
 * 中央沉浸舞台画布（.stage-zone）：
 * - 承载 WebGPU / WebGL2 Engine；
 * - 2D 模式：滚轮缩放、空格/中键平移、立绘拖拽（自动深度透视缩放）、缩放/旋转手柄、接地点编辑、四角透视变形、地平线参考线、光源拖拽与点选对焦；
 * - 深度/法线模式：实时物理测距探针（米）+ 法线预览 + 真实米制等深色带；
 * - 3D 模式：纯物理米制 3D 视口（原相机/多视角预设、2D 画中画小预览、3D 光源与人物直接拖拽、键盘微调）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { sceneDepth } from '@/algo/camera'
import {
  clamp,
  docToScreen,
  fitView,
  screenToDoc,
  zoomAt,
  type Point,
  type Size,
  type ViewTransform,
} from '@/algo/geometry'
import { startEngineSync } from '@/app/engineSync'
import { HeroMark } from '@/app/HeroMark'
import { importFiles, pickFiles } from '@/app/importer'
import { Engine } from '@/engine/Engine'
import { focusPoint } from '@/focus/params'
import { characterBox, characterGround, characterUV } from '@/fusion/placement'
import { MAX_LIGHTS, newDirectionalLight, newPointLight, resolveActiveLight } from '@/lighting/model'
import { computeBallPreview } from '@/lighting/preview'
import { pickAlpha, pickColor, sampleDepth } from '@/lighting/sampling'
import { planeHit } from '@/scene3d/drag'
import { buildSceneLayout, lampFromWorld, type SceneLayout } from '@/scene3d/layout'
import { pickSurface, skyPixel, surfaceModel } from '@/scene3d/pick'
import {
  cameraProjection,
  defaultOrbit,
  directionToCamera,
  ORBIT_PITCH_LIMIT,
  orbitFromCamera,
  orbitProjection,
  presetOrbit,
  screenRay,
  type OrbitCamera,
  type Projection,
  type View3dPreset,
} from '@/scene3d/space'
import { cameraFocal, worldToCamera } from '@/spatial/camera'
import { perspectiveScaleForDrag } from '@/spatial/character'
import { colormapCssGradient } from '@/spatial/depthColormap'
import { extractDepthContourLabels } from '@/spatial/depthContours'
import { depthDisplayIsLog, depthDisplayTicks, depthScaleFor, isMetricDepth, sceneRangeMeters } from '@/spatial/depthScale'
import { getDepthResult, useDepth } from '@/state/depth'
import { beginDepthStroke, currentDepthEdit, endDepthStroke, extendDepthStroke, strokeRadius, useDepthBrush } from '@/state/depthEdit'
import { useEngine } from '@/state/engine'
import { characterInfo, useFusion } from '@/state/fusion'
import { getAnalysis, useLighting } from '@/state/lighting'
import { dragWorldGround, finishPlacement, placeAt, type SnapGesture } from '@/state/placement'
import { useApp } from '@/state/store'
import { useUI } from '@/state/ui'
import { Button } from '@/ui/Button'
import { CalibrationOverlay } from './CalibrationOverlay'
import { DepthBrush } from './DepthBrush'
import { LightOverlay } from './LightOverlay'
import { MaskGizmo } from './MaskGizmo'
import { PlacementOverlay } from './PlacementOverlay'
import { RegionBrush } from './RegionBrush'
import { View3DOverlay } from './View3DOverlay'
import { WarpOverlay } from './WarpOverlay'

interface ProbeInfo {
  x: number
  y: number
  zMeters: number
  normal: [number, number, number]
  sky: boolean
}

type DragState =
  | { kind: 'pan'; startX: number; startY: number; panX: number; panY: number }
  | { kind: 'char'; lastDoc: Point }
  | ({ kind: 'snap'; start: Point; offset: Point; radius: number; moved: boolean } & SnapGesture)
  | { kind: 'scale'; center: Point; startDist: number; startScale: number }
  | { kind: 'rotate'; center: Point; startAngle: number; startRot: number }
  | { kind: 'ground' }
  | { kind: 'orbit'; clickGround?: Point; startX: number; startY: number; yaw: number; pitch: number }
  | { kind: 'orbitPan'; startX: number; startY: number; target: [number, number, number] }
  | ({ kind: 'char3d'; planeY: number; heightMeters: number; offsetWorld: [number, number, number] } & SnapGesture)
  | { kind: 'paint3d'; last: Point }

export function StageCanvas() {
  const containerRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<ViewTransform>({ zoom: 1, panX: 0, panY: 0 })
  const viewportRef = useRef<Size>({ width: 1, height: 1 })
  const orbitRef = useRef<OrbitCamera | null>(null)
  const cameraViewRef = useRef(false)
  const dragRef = useRef<DragState | null>(null)
  const spaceRef = useRef(false)
  const lastBgIdRef = useRef<string | null>(null)

  const [viewport, setViewport] = useState<Size>({ width: 1, height: 1 })
  const [view, setView] = useState<ViewTransform>({ zoom: 1, panX: 0, panY: 0 })
  const [probe, setProbe] = useState<ProbeInfo | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [cameraView, setCameraView] = useState(false)
  const [showPip, setShowPip] = useState(true)
  const [orbit, setOrbit] = useState<OrbitCamera | null>(null)
  const [hoverChar3d, setHoverChar3d] = useState(false)
  const [cursor3d, setCursor3d] = useState<Point | null>(null)
  const [spaceHeld, setSpaceHeld] = useState(false)

  const doc = useApp((s) => s.doc)
  const engine = useEngine((s) => s.engine)
  const engineError = useEngine((s) => s.error)
  const viewMode = useUI((s) => s.viewMode)
  const depthColormap = useUI((s) => s.depthColormap)
  const pane = useUI((s) => s.pane)
  const postTab = useUI((s) => s.postTab)
  const gradeTab = useUI((s) => s.gradeTab)
  const placeTool = useUI((s) => s.placeTool)
  const placeShowGuide = useUI((s) => s.placeShowGuide)
  const pickFocusMode = useUI((s) => s.pickFocusMode)
  const selectedLightId = useLighting((s) => s.selectedId)
  const lightTool = useLighting((s) => s.tool)
  const showBall = useLighting((s) => s.showBall)
  const depthBrushSize = useDepthBrush((s) => s.size)
  const depthVersion = useDepth((s) => s.resultsVersion)
  useFusion((s) => s.character)
  useFusion((s) => s.warped)

  const bgDepth = getDepthResult(doc.background?.id)
  const range = sceneRangeMeters(bgDepth, doc.scene.scaleFactor)

  const updateOrbit = useCallback((next: OrbitCamera | null) => {
    orbitRef.current = next
    setOrbit(next)
  }, [])

  const applyView = useCallback((next: ViewTransform) => {
    viewRef.current = next
    setView(next)
    const eng = useEngine.getState().engine
    if (eng) eng.setView(next, viewportRef.current)
    useUI.getState().setZoomPercent(Math.round(next.zoom * 100))
  }, [])

  const fitCurrent = useCallback(() => {
    const bg = useApp.getState().doc.background
    const vp = viewportRef.current
    if (!bg || vp.width <= 1 || vp.height <= 1) return
    const fitted = fitView(bg, vp, 0.07)
    applyView(fitted)
  }, [applyView])

  // 订阅底部 Dock 栏的缩放/适配按钮与背景切换事件
  useEffect(() => {
    const offUI = useUI.subscribe((next, prev) => {
      const action = next.zoomAction
      if (!action || action === prev.zoomAction || !useApp.getState().doc.background) return
      if (action.kind === 'fit') {
        if (next.viewMode === 'view3d') {
          updateOrbit(null)
          cameraViewRef.current = false
          setCameraView(false)
        } else {
          fitCurrent()
        }
        return
      }
      const factor = action.kind === 'in' ? 1.25 : 1 / 1.25
      const vp = viewportRef.current
      applyView(zoomAt(viewRef.current, factor, { x: vp.width / 2, y: vp.height / 2 }))
    })

    const offApp = useApp.subscribe((next, prev) => {
      const bgId = next.doc.background?.id ?? null
      if (bgId && bgId !== prev.doc.background?.id && bgId !== lastBgIdRef.current) {
        lastBgIdRef.current = bgId
        updateOrbit(null)
        cameraViewRef.current = false
        setCameraView(false)
        fitCurrent()
      }
    })

    return () => {
      offUI()
      offApp()
    }
  }, [applyView, fitCurrent, updateOrbit])

  // 初始化 WebGPU / WebGL2 Engine（每次挂载创建独立 canvas，避免 StrictMode 争用同一上下文）
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const canvas = document.createElement('canvas')
    canvas.className = 'absolute inset-0 block w-full h-full'
    host.appendChild(canvas)

    let disposed = false
    let stopSync: (() => void) | null = null
    let instance: Engine | null = null

    const q = new URLSearchParams(location.search)
    Engine.create(canvas, { forceWebGL: q.get('renderer') === 'webgl' })
      .then((eng) => {
        if (disposed) {
          eng.dispose()
          return
        }
        instance = eng
        eng.setBackdrop(useUI.getState().colorMode)
        useEngine.getState().setEngine(eng)
        const rect = containerRef.current?.getBoundingClientRect()
        if (rect && rect.width > 1 && rect.height > 1) {
          viewportRef.current = { width: Math.round(rect.width), height: Math.round(rect.height) }
        }
        const bg = useApp.getState().doc.background
        if (bg) {
          const fitted = fitView(bg, viewportRef.current, 0.07)
          viewRef.current = fitted
          setView(fitted)
          useUI.getState().setZoomPercent(Math.round(fitted.zoom * 100))
        }
        eng.setView(viewRef.current, viewportRef.current)
        stopSync = startEngineSync(eng)
      })
      .catch((e) => {
        if (!disposed) useEngine.getState().setError(e instanceof Error ? e.message : String(e))
      })

    return () => {
      disposed = true
      stopSync?.()
      instance?.dispose()
      useEngine.getState().setEngine(null)
      canvas.remove()
    }
  }, [])

  // 容器尺寸响应
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect
      if (!r) return
      const sz = { width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) }
      viewportRef.current = sz
      setViewport(sz)
      const eng = useEngine.getState().engine
      if (eng) eng.setView(viewRef.current, sz)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 计算当前 3D 视口布局与投影（纯派生值，不触发额外 render）
  const scene3dState: { layout: SceneLayout; projection: Projection } | null = (() => {
    if (viewMode !== 'view3d' || !doc.background) return null
    const info = characterInfo(doc)
    const rawLayout = buildSceneLayout(doc, bgDepth, info)
    if (!rawLayout) return null
    const layout = pane === 'scene' ? { ...rawLayout, character: null } : rawLayout
    const activeOrbit = orbit ?? defaultOrbit(layout.target, layout.reference)
    const projection = cameraView
      ? cameraProjection(doc.scene, doc.background, viewport)
      : orbitProjection(activeOrbit, viewport)
    return { layout, projection }
  })()

  // 将 3D 状态同步到 GPU Engine
  useEffect(() => {
    if (!engine) return
    if (!scene3dState || !doc.background || viewMode !== 'view3d') {
      engine.setScene3d(null)
      return
    }
    if (!orbitRef.current) {
      orbitRef.current = defaultOrbit(scene3dState.layout.target, scene3dState.layout.reference)
    }
    const info = characterInfo(doc)
    const ball = pane === 'fusion' && showBall ? computeBallPreview(doc, getAnalysis(doc.background.id), bgDepth, info?.bbox) : null
    engine.setScene3d({
      projection: scene3dState.projection,
      cameraView,
      showPip,
      layout: scene3dState.layout,
      scene: doc.scene,
      size: doc.background,
      depth: bgDepth,
      ball,
      selected: pane === 'fusion' ? selectedLightId : null,
    })
  }, [engine, scene3dState, doc, bgDepth, viewMode, pane, cameraView, showPip, showBall, selectedLightId, depthVersion])

  // 空格平移 + 3D 键盘方向微调
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return
      if (e.code === 'Space') {
        spaceRef.current = true
        setSpaceHeld(true)
        return
      }
      if (useUI.getState().viewMode === 'view3d' && orbitRef.current) {
        const key = e.key.toLowerCase()
        if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'a', 'd', 'w', 's'].includes(key)) {
          e.preventDefault()
          cameraViewRef.current = false
          setCameraView(false)
          const o = { ...orbitRef.current }
          const yawStep = 0.09
          const pitchStep = 0.07
          if (key === 'arrowleft' || key === 'a') o.yaw -= yawStep
          if (key === 'arrowright' || key === 'd') o.yaw += yawStep
          if (key === 'arrowup' || key === 'w') o.pitch = clamp(o.pitch + pitchStep, -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT)
          if (key === 'arrowdown' || key === 's') o.pitch = clamp(o.pitch - pitchStep, -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT)
          updateOrbit(o)
        }
      }
    }
    const onUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        spaceRef.current = false
        setSpaceHeld(false)
      }
    }
    window.addEventListener('keydown', onDown)
    window.addEventListener('keyup', onUp)
    return () => {
      window.removeEventListener('keydown', onDown)
      window.removeEventListener('keyup', onUp)
    }
  }, [updateOrbit])

  const handle3dPreset = useCallback(
    (preset: View3dPreset) => {
      if (preset === 'camera') {
        cameraViewRef.current = true
        setCameraView(true)
        return
      }
      const stDoc = useApp.getState().doc
      if (!stDoc.background) return
      const depth = getDepthResult(stDoc.background.id)
      const layout = buildSceneLayout(stDoc, depth, characterInfo(stDoc))
      if (!layout) return
      updateOrbit(presetOrbit(preset, layout.target, layout.reference))
      cameraViewRef.current = false
      setCameraView(false)
    },
    [updateOrbit],
  )

  // 立绘 2D 变换选框、旋转/缩放手柄与接地点：仅在「摆放」页面显示
  const charOverlay = (() => {
    if (pane !== 'place' || viewMode !== 'composite' || !doc.background || !doc.character) return null
    const info = characterInfo(doc)
    const box = characterBox(doc, info?.bbox)
    if (box.length !== 4) return null
    const scrBox = box.map((p) => docToScreen(view, p))
    const ground = docToScreen(view, characterGround(doc, doc.background, info?.bbox, bgDepth))
    const center = docToScreen(view, { x: doc.charTransform.x, y: doc.charTransform.y })
    const xs = scrBox.map((p) => p.x)
    const ys = scrBox.map((p) => p.y)
    const minX = Math.min(...xs)
    const maxX = Math.max(...xs)
    const minY = Math.min(...ys)
    const maxY = Math.max(...ys)
    return {
      minX,
      maxX,
      minY,
      maxY,
      ground,
      center,
      rotateHandle: { x: (minX + maxX) / 2, y: minY - 26 },
    }
  })()

  // 焦点标记：仅在「后期 → 后处理」页面开启景深且有显式对焦点/选点模式时显示
  const focusMarker = (() => {
    if (pane !== 'post' || postTab !== 'lens' || viewMode !== 'composite' || !doc.background || !doc.focus.dof.enabled) return null
    if (!pickFocusMode && !doc.focus.target) return null
    const pt = focusPoint(doc, characterInfo(doc))
    return pt ? docToScreen(view, pt) : null
  })()

  const activePlaceTool = pane === 'place' ? placeTool : null

  const snapping = activePlaceTool === 'transform' && doc.automation.placement

  const handleWheel = (e: React.WheelEvent) => {
    const r = containerRef.current?.getBoundingClientRect()
    if (!r) return
    if (viewMode === 'view3d' && doc.background) {
      e.preventDefault()
      if (cameraViewRef.current && scene3dState) {
        updateOrbit(orbitFromCamera(scene3dState.projection, scene3dState.layout.target))
        cameraViewRef.current = false
        setCameraView(false)
      }
      const base = orbitRef.current ?? (scene3dState ? defaultOrbit(scene3dState.layout.target, scene3dState.layout.reference) : null)
      if (!base) return
      const factor = Math.exp(e.deltaY * 0.0012)
      updateOrbit({
        ...base,
        distance: clamp(base.distance * factor, 0.18, 90),
      })
      return
    }
    if (!doc.background) return
    e.preventDefault()
    const mx = e.clientX - r.left
    const my = e.clientY - r.top
    const factor = Math.exp(-e.deltaY * 0.0014)
    applyView(zoomAt(viewRef.current, factor, { x: mx, y: my }))
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = containerRef.current?.getBoundingClientRect()
    if (!r || !doc.background) return
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top
    e.currentTarget.setPointerCapture(e.pointerId)

    // 3D 视口：摆放页直接点中立绘本体沿地面拖动或 3D 浮雕深度绘制、融合页点击表面放灯/吸管取色、其余轨道/平移
    if (viewMode === 'view3d') {
      let clickGround: Point | undefined
      if (scene3dState && e.button === 0 && !e.shiftKey && !spaceRef.current) {
        const ray = screenRay(scene3dState.projection, { x: sx, y: sy })
        const chDepth = getDepthResult(doc.character?.id)
        const edit = currentDepthEdit(doc)
        const model = surfaceModel(doc, scene3dState.layout.scale, scene3dState.layout.gridY, bgDepth, chDepth, characterInfo(doc), edit)
        const hit = model ? pickSurface(model, ray, 0.02 * scene3dState.layout.reference, 80 * scene3dState.layout.reference) : null

        if (snapping && hit?.on === 'background' && hit.doc) clickGround = hit.doc

        // 摆放页：深度画笔工具在 3D 立绘浮雕表面直接涂抹，否则点击立绘本体沿接地水平面拖动
        if (pane === 'place' && hit?.on === 'character' && scene3dState.layout.character) {
          if (placeTool === 'depth' && hit.doc) {
            const p = scene3dState.projection
            const vx = hit.point[0] - p.position[0]
            const vy = hit.point[1] - p.position[1]
            const vz = hit.point[2] - p.position[2]
            const along = -(vx * p.back[0] + vy * p.back[1] + vz * p.back[2])
            const zCam = Math.max(0.05, -worldToCamera(doc.scene, hit.point)[2])
            const rDoc = (((depthBrushSize / 2) * along) / Math.max(p.focal, 1)) * (cameraFocal(doc.scene, doc.background) / zCam)
            if (!beginDepthStroke(characterUV(doc, hit.doc).point, strokeRadius(doc, hit.doc, rDoc))) {
              useUI.getState().notify('立绘深度尚未计算完成，请稍候再试', 'warn')
              return
            }
            dragRef.current = { kind: 'paint3d', last: { x: sx, y: sy } }
            return
          }
          const planeY = scene3dState.layout.character.groundWorld[1]
          const groundHit = planeHit(ray, [0, planeY, 0], [0, 1, 0])
          if (groundHit) {
            useApp.getState().beginGesture()
            const g = scene3dState.layout.character.groundWorld
            dragRef.current = {
              kind: 'char3d',
              planeY,
              heightMeters: scene3dState.layout.character.heightMeters,
              offsetWorld: [g[0] - groundHit[0], 0, g[2] - groundHit[2]],
            }
            return
          }
        }

        // 融合页：放灯 / 吸管工具或按住 Ctrl 点击表面放灯
        const curLightTool = useLighting.getState().tool
        if (pane === 'fusion' && (curLightTool !== 'select' || e.ctrlKey)) {
          const action = curLightTool === 'select' ? 'add' : curLightTool
          const app = useApp.getState()
          if (action === 'add') {
            if (app.doc.lighting.lights.length >= MAX_LIGHTS) {
              useUI.getState().notify(`最多只能添加 ${MAX_LIGHTS} 盏光源`, 'warn')
            } else if (hit) {
              // 稍微沿视线朝相机退一点，避免贴在表面内部被自阴影遮挡
              const lift = 0.06 * scene3dState.layout.reference
              const posWorld: [number, number, number] = [
                hit.point[0] - ray.dir[0] * lift,
                hit.point[1] - ray.dir[1] * lift,
                hit.point[2] - ray.dir[2] * lift,
              ]
              const mapped = lampFromWorld(app.doc.scene, doc.background, scene3dState.layout.scale, posWorld)
              if (mapped) {
                const zM = sceneDepth(mapped.depth, scene3dState.layout.scale)
                const light = newPointLight(mapped, 1.1, Number(clamp(zM * 0.45, 0.8, 5).toFixed(2)))
                app.addLight(light)
                useLighting.getState().select(light.id)
                useUI.getState().notify('已在 3D 表面放置点光源')
              }
            } else {
              const dir = directionToCamera(app.doc.scene, ray.dir)
              const light = newDirectionalLight(0.85)
              light.direction = dir
              app.addLight(light)
              useLighting.getState().select(light.id)
              useUI.getState().notify('已按 3D 视线方向添加太阳方向光')
            }
          } else if (action === 'pick') {
            const pt = hit?.doc ?? skyPixel(app.doc.scene, doc.background, ray.dir)
            const targetId = resolveActiveLight(app.doc.lighting.lights, useLighting.getState().selectedId)?.id
            const color = pt && targetId ? pickColor(doc.background.id, pt, doc.background) : null
            if (targetId && color) {
              app.updateLight(targetId, { color, kelvin: null })
              useUI.getState().notify('已从 3D 场景吸取光色')
            }
          }
          useLighting.getState().setTool('select')
          return
        }
      }

      if (cameraViewRef.current && scene3dState) {
        orbitRef.current = orbitFromCamera(scene3dState.projection, scene3dState.layout.target)
        cameraViewRef.current = false
        setCameraView(false)
      }
      if (!orbitRef.current) return
      if (e.button === 1 || e.button === 2 || e.shiftKey || spaceRef.current) {
        dragRef.current = { kind: 'orbitPan', startX: sx, startY: sy, target: [...orbitRef.current.target] }
      } else {
        dragRef.current = { kind: 'orbit', clickGround, startX: sx, startY: sy, yaw: orbitRef.current.yaw, pitch: orbitRef.current.pitch }
      }
      return
    }

    if (e.button === 1 || spaceRef.current) {
      dragRef.current = { kind: 'pan', startX: sx, startY: sy, panX: viewRef.current.panX, panY: viewRef.current.panY }
      return
    }

    const docPt = screenToDoc(viewRef.current, { x: sx, y: sy })

    if (pane === 'post' && pickFocusMode) {
      const ch = doc.character
      let pickedChar = false
      if (ch) {
        const uvHit = characterUV(doc, docPt)
        if (uvHit.inside && pickAlpha(ch.id, uvHit.point) > 0.5) {
          useApp.getState().patchFocus({ target: { kind: 'character', u: uvHit.point.x, v: uvHit.point.y } })
          pickedChar = true
        }
      }
      if (!pickedChar) {
        useApp.getState().patchFocus({
          target: {
            kind: 'background',
            x: clamp(docPt.x, 0, doc.background.width),
            y: clamp(docPt.y, 0, doc.background.height),
          },
        })
      }
      useUI.getState().setPickFocusMode(false)
      if (pickedChar) {
        useUI.getState().notify('已对焦至立绘所选位置（随立绘移动）')
      } else {
        const z = bgDepth ? sceneDepth(sampleDepth(bgDepth, docPt, doc.background).depth, depthScaleFor(bgDepth, doc.scene.scaleFactor)) : null
        useUI.getState().notify(z ? `已对焦至背景 ${z.toFixed(2)} m` : '已更新对焦点')
      }
      return
    }

    if (viewMode !== 'composite' || pane !== 'place') {
      dragRef.current = { kind: 'pan', startX: sx, startY: sy, panX: viewRef.current.panX, panY: viewRef.current.panY }
      return
    }

    // 以下仅在「摆放」页面响应
    if (activePlaceTool === 'ground' && doc.character) {
      useApp.getState().beginGesture()
      const uv = characterUV(doc, docPt).point
      useApp.getState().patchFusion({ ground: { u: clamp(uv.x, 0, 1), v: clamp(uv.y, 0, 1) } }, false)
      dragRef.current = { kind: 'ground' }
      return
    }

    if (activePlaceTool === 'perspective' || activePlaceTool === 'mesh' || activePlaceTool === 'depth' || activePlaceTool === 'region') {
      dragRef.current = { kind: 'pan', startX: sx, startY: sy, panX: viewRef.current.panX, panY: viewRef.current.panY }
      return
    }

    // 立绘旋转手柄
    if (charOverlay && Math.hypot(sx - charOverlay.rotateHandle.x, sy - charOverlay.rotateHandle.y) <= 16) {
      useApp.getState().beginGesture()
      dragRef.current = {
        kind: 'rotate',
        center: { x: doc.charTransform.x, y: doc.charTransform.y },
        startAngle: Math.atan2(docPt.y - doc.charTransform.y, docPt.x - doc.charTransform.x),
        startRot: doc.charTransform.rotation,
      }
      return
    }

    // 立绘右下角缩放手柄
    if (charOverlay && Math.hypot(sx - charOverlay.maxX, sy - charOverlay.maxY) <= 18) {
      useApp.getState().beginGesture()
      dragRef.current = {
        kind: 'scale',
        center: { x: doc.charTransform.x, y: doc.charTransform.y },
        startDist: Math.max(10, Math.hypot(docPt.x - doc.charTransform.x, docPt.y - doc.charTransform.y)),
        startScale: doc.charTransform.scale,
      }
      return
    }

    // 点击按落脚点摆放，抓住立绘时保留鼠标到脚底的偏移，移动阈值区分点击和拖动。
    if (snapping && charOverlay && e.button === 0 && doc.character) {
      const uv = characterUV(doc, docPt)
      const grabbed = uv.inside && pickAlpha(doc.character.id, uv.point) > 0.5
      const foot = screenToDoc(viewRef.current, charOverlay.ground)
      useApp.getState().beginGesture()
      dragRef.current = {
        kind: 'snap',
        start: docPt,
        offset: grabbed ? { x: foot.x - docPt.x, y: foot.y - docPt.y } : { x: 0, y: 0 },
        radius: Math.min(24 / viewRef.current.zoom, doc.background.width * 0.05),
        moved: false,
      }
      return
    }

    // 立绘本体拖动
    if (
      charOverlay &&
      sx >= charOverlay.minX - 10 &&
      sx <= charOverlay.maxX + 10 &&
      sy >= charOverlay.minY - 10 &&
      sy <= charOverlay.maxY + 10
    ) {
      useApp.getState().beginGesture()
      dragRef.current = { kind: 'char', lastDoc: docPt }
      return
    }

    dragRef.current = { kind: 'pan', startX: sx, startY: sy, panX: viewRef.current.panX, panY: viewRef.current.panY }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = containerRef.current?.getBoundingClientRect()
    if (!r) return
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top

    if ((viewMode === 'depth' || viewMode === 'normal') && doc.background && bgDepth) {
      const p = screenToDoc(viewRef.current, { x: sx, y: sy })
      if (p.x >= 0 && p.x <= doc.background.width && p.y >= 0 && p.y <= doc.background.height) {
        const { width: gw, height: gh } = bgDepth.guideSize
        const gx = clamp(Math.floor((p.x / doc.background.width) * gw), 0, gw - 1)
        const gy = clamp(Math.floor((p.y / doc.background.height) * gh), 0, gh - 1)
        const idx = gy * gw + gx
        const zMeters = sceneDepth(bgDepth.depth[idx], depthScaleFor(bgDepth, doc.scene.scaleFactor))
        const sky = (bgDepth.sky?.[idx] ?? 0) > 0.5
        const nx = (bgDepth.normal[idx * 4] / 255) * 2 - 1
        const ny = (bgDepth.normal[idx * 4 + 1] / 255) * 2 - 1
        const nz = (bgDepth.normal[idx * 4 + 2] / 255) * 2 - 1
        setProbe({ x: sx, y: sy, zMeters, normal: [nx, ny, nz], sky })
      } else {
        setProbe(null)
      }
    } else if (probe) {
      setProbe(null)
    }

    const drag = dragRef.current
    if (viewMode === 'view3d' && pane === 'place' && scene3dState && doc.character) {
      setCursor3d({ x: sx, y: sy })
      if (!drag) {
        const ray = screenRay(scene3dState.projection, { x: sx, y: sy })
        const chDepth = getDepthResult(doc.character.id)
        const model = surfaceModel(doc, scene3dState.layout.scale, scene3dState.layout.gridY, bgDepth, chDepth, characterInfo(doc), currentDepthEdit(doc))
        const hit = model ? pickSurface(model, ray, 0.02 * scene3dState.layout.reference, 80 * scene3dState.layout.reference) : null
        const over = hit?.on === 'character'
        if (over !== hoverChar3d) setHoverChar3d(over)
        return
      }
    } else if (hoverChar3d && (viewMode !== 'view3d' || pane !== 'place')) {
      setHoverChar3d(false)
      setCursor3d(null)
    }
    if (!drag || !doc.background) return

    if (drag.kind === 'paint3d' && scene3dState) {
      if (Math.hypot(sx - drag.last.x, sy - drag.last.y) < depthBrushSize / 8) return
      drag.last = { x: sx, y: sy }
      const stDoc = useApp.getState().doc
      const ray = screenRay(scene3dState.projection, { x: sx, y: sy })
      const chDepth = getDepthResult(stDoc.character?.id)
      const model = surfaceModel(stDoc, scene3dState.layout.scale, scene3dState.layout.gridY, bgDepth, chDepth, characterInfo(stDoc), currentDepthEdit(stDoc))
      const hit = model ? pickSurface(model, ray, 0.02 * scene3dState.layout.reference, 80 * scene3dState.layout.reference) : null
      if (hit?.on === 'character' && hit.doc) {
        extendDepthStroke(characterUV(stDoc, hit.doc).point)
      }
      return
    }

    if (drag.kind === 'char3d' && scene3dState) {
      const hit = planeHit(screenRay(scene3dState.projection, { x: sx, y: sy }), [0, drag.planeY, 0], [0, 1, 0])
      if (!hit) return
      const targetGround: [number, number, number] = [
        hit[0] + drag.offsetWorld[0],
        drag.planeY,
        hit[2] + drag.offsetWorld[2],
      ]
      dragWorldGround(targetGround, drag.heightMeters, drag)
      return
    }

    if (drag.kind === 'pan') {
      applyView({ ...viewRef.current, panX: drag.panX + (sx - drag.startX), panY: drag.panY + (sy - drag.startY) })
      return
    }

    if (drag.kind === 'orbit' && orbitRef.current) {
      if (drag.clickGround && Math.hypot(sx - drag.startX, sy - drag.startY) < 4) return
      drag.clickGround = undefined
      updateOrbit({
        ...orbitRef.current,
        yaw: drag.yaw - (sx - drag.startX) * 0.008,
        pitch: clamp(drag.pitch + (sy - drag.startY) * 0.008, -ORBIT_PITCH_LIMIT, ORBIT_PITCH_LIMIT),
      })
      return
    }

    if (drag.kind === 'orbitPan' && orbitRef.current) {
      const proj = orbitProjection(orbitRef.current, viewportRef.current)
      const k = orbitRef.current.distance * 0.0022
      const dx = -(sx - drag.startX) * k
      const dy = (sy - drag.startY) * k
      updateOrbit({
        ...orbitRef.current,
        target: [
          drag.target[0] + proj.right[0] * dx + proj.up[0] * dy,
          drag.target[1] + proj.right[1] * dx + proj.up[1] * dy,
          drag.target[2] + proj.right[2] * dx + proj.up[2] * dy,
        ],
      })
      return
    }

    const docPt = screenToDoc(viewRef.current, { x: sx, y: sy })

    if (drag.kind === 'snap') {
      if (!drag.moved && Math.hypot(docPt.x - drag.start.x, docPt.y - drag.start.y) * viewRef.current.zoom < 4) return
      drag.moved = true
      placeAt({ x: docPt.x + drag.offset.x, y: docPt.y + drag.offset.y }, drag.radius, drag)
      return
    }

    if (drag.kind === 'ground' && doc.character) {
      const uv = characterUV(doc, docPt).point
      useApp.getState().patchFusion({ ground: { u: clamp(uv.x, 0, 1), v: clamp(uv.y, 0, 1) } }, false)
      return
    }

    if (drag.kind === 'rotate') {
      const a = Math.atan2(docPt.y - drag.center.y, docPt.x - drag.center.x)
      const nextRot = drag.startRot + (a - drag.startAngle)
      useApp.getState().setCharTransform({ rotation: nextRot }, false)
      return
    }

    if (drag.kind === 'scale') {
      const dist = Math.max(8, Math.hypot(docPt.x - drag.center.x, docPt.y - drag.center.y))
      const nextScale = clamp((drag.startScale * dist) / drag.startDist, 0.05, 8)
      useApp.getState().setCharTransform({ scale: nextScale }, false)
      return
    }

    if (drag.kind === 'char') {
      const st = useApp.getState()
      const dx = docPt.x - drag.lastDoc.x
      const dy = docPt.y - drag.lastDoc.y
      const prevGround = characterGround(st.doc, doc.background, characterInfo(st.doc)?.bbox, bgDepth)
      const nextX = st.doc.charTransform.x + dx
      const nextY = st.doc.charTransform.y + dy
      const nextGround = { x: prevGround.x + dx, y: prevGround.y + dy }

      let nextScale = st.doc.charTransform.scale
      if (st.doc.fusion.autoDepthScale && st.doc.fusion.depthMeters === null && bgDepth) {
        const ratio = perspectiveScaleForDrag(bgDepth, prevGround, nextGround, doc.background)
        nextScale = clamp(nextScale * ratio, 0.05, 8)
      }
      drag.lastDoc = docPt
      st.setCharTransform({ x: nextX, y: nextY, scale: nextScale }, false)
    }
  }

  const endDrag = (click = false) => {
    const drag = dragRef.current
    if (!drag) return
    const k = drag.kind
    dragRef.current = null
    if (drag.kind === 'snap' || drag.kind === 'char3d') {
      if (click && drag.kind === 'snap' && !drag.moved) placeAt(drag.start, drag.radius, drag)
      finishPlacement(drag)
    } else if (click && drag.kind === 'orbit' && drag.clickGround && doc.background) {
      placeAt(drag.clickGround, doc.background.width * 0.015)
    } else if (k === 'paint3d') {
      endDepthStroke()
    } else if (k === 'char' || k === 'scale' || k === 'rotate' || k === 'ground') {
      useApp.getState().endGesture()
    }
  }

  const handleDoubleClick = () => {
    if (viewMode === 'view3d') {
      handle3dPreset('iso')
    } else {
      fitCurrent()
    }
  }

  const zTicks = depthDisplayTicks(range, 5)
  const depthIsLog = depthDisplayIsLog(range)

  // 提取真实物理米制等深白线上的小数字标注点（内部按 bgDepth + scaleFactor 缓存，拖动/缩放画布零重算）
  const contourLabels =
    viewMode === 'depth' && bgDepth && isMetricDepth(bgDepth)
      ? extractDepthContourLabels(bgDepth, doc.scene.scaleFactor)
      : []

  // 将等深线标注映射到当前屏幕坐标，并按屏幕像素间距去重防重叠
  const screenContourLabels: Array<{ x: number; y: number; text: string; major: boolean; key: string }> = []
  if (doc.background && contourLabels.length > 0) {
    const minDist = 42
    for (let i = 0; i < contourLabels.length; i++) {
      const lb = contourLabels[i]
      const pt = docToScreen(view, { x: lb.u * doc.background.width, y: lb.v * doc.background.height })
      if (pt.x < 18 || pt.x > viewport.width - 18 || pt.y < 18 || pt.y > viewport.height - 18) continue
      if (screenContourLabels.some((o) => Math.hypot(o.x - pt.x, o.y - pt.y) < minDist)) continue
      screenContourLabels.push({ x: pt.x, y: pt.y, text: lb.text, major: lb.major, key: `${lb.meters}-${i}` })
    }
  }

  return (
    <div
      ref={containerRef}
      className="stage-zone flex-1 relative overflow-hidden flex items-center justify-center"
      style={{
        cursor:
          pickFocusMode || activePlaceTool === 'ground' || (snapping && viewMode === 'composite')
            ? 'crosshair'
            : viewMode === 'view3d'
              ? pane === 'fusion' && lightTool === 'add'
                ? 'copy'
                : pane === 'fusion' && lightTool === 'pick'
                  ? 'crosshair'
                  : hoverChar3d
                    ? placeTool === 'depth'
                      ? 'none'
                      : 'move'
                    : 'grab'
              : viewMode === 'depth' || viewMode === 'normal'
                ? 'crosshair'
                : 'default',
      }}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={() => endDrag(true)}
      onPointerCancel={() => endDrag()}
      onPointerLeave={() => {
        endDrag()
        setProbe(null)
        setCursor3d(null)
        setHoverChar3d(false)
      }}
      onDoubleClick={handleDoubleClick}
      onContextMenu={(e) => {
        if (viewMode === 'view3d') e.preventDefault()
      }}
      onDragOver={(e) => {
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragOver(false)
        if (e.dataTransfer.files?.length) void importFiles(e.dataTransfer.files, 'auto')
      }}
    >
      <div ref={hostRef} className="absolute inset-0 pointer-events-none" />

      {/* 空画布欢迎页：接入原版动态矢量 Logo HeroMark */}
      {!doc.background && !engineError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 p-8 text-center pointer-events-auto">
          <HeroMark className="w-60 max-w-[65vw] drop-shadow-2xl" idPrefix="stage-hero" />
          <div className="space-y-1.5 max-w-md">
            <h1 className="text-2xl font-semibold tracking-tight">Anime2Rel</h1>
            <p className="text-[14px] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
              拖入或选择背景照片与透明立绘
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <Button variant="filled" onPress={() => pickFiles('background')}>
              选择背景照片
            </Button>
            <Button variant="tonal" onPress={() => pickFiles('character')}>
              选择透明立绘
            </Button>
          </div>
        </div>
      )}

      {/* GPU 错误 */}
      {engineError && (
        <div className="absolute inset-0 flex items-center justify-center p-6">
          <div className="md-card p-6 max-w-md space-y-2 border" style={{ borderColor: 'var(--error)' }}>
            <div className="font-semibold text-base" style={{ color: 'var(--error)' }}>
              GPU 渲染引擎初始化失败
            </div>
            <div className="text-sm" style={{ color: 'var(--on-surface-variant)' }}>
              {engineError}
            </div>
          </div>
        </div>
      )}

      {/* 「场景」页面专属交互式相机标定层；「摆放」页开启参考形状时以 guideOnly 模式叠加 */}
      {pane === 'scene' && viewMode === 'composite' && doc.background && <CalibrationOverlay view={view} viewport={viewport} />}
      {pane === 'place' && placeShowGuide && viewMode === 'composite' && doc.background && (
        <CalibrationOverlay view={view} viewport={viewport} guideOnly />
      )}

      {/* 四角透视 / 网格变形控件 */}
      {viewMode === 'composite' && doc.character && (activePlaceTool === 'perspective' || activePlaceTool === 'mesh') && (
        <WarpOverlay mode={activePlaceTool} view={view} />
      )}

      {/* 立绘 2D 深度画笔 & 自定义遮挡区域画笔 */}
      {viewMode === 'composite' && activePlaceTool === 'depth' && <DepthBrush view={view} passThrough={spaceHeld} />}
      {viewMode === 'composite' && activePlaceTool === 'region' && <RegionBrush view={view} passThrough={spaceHeld} />}

      {/* 3D 视图中深度画笔悬停在立绘浮雕上时的画笔圆环光标 */}
      {viewMode === 'view3d' && pane === 'place' && placeTool === 'depth' && hoverChar3d && cursor3d && (
        <svg className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-20">
          <circle cx={cursor3d.x} cy={cursor3d.y} r={depthBrushSize / 2} fill="none" stroke="rgba(0,0,0,0.6)" strokeWidth={3} />
          <circle cx={cursor3d.x} cy={cursor3d.y} r={depthBrushSize / 2} fill="none" stroke="white" strokeWidth={1.5} />
        </svg>
      )}

      {snapping && viewMode === 'composite' && bgDepth && (
        <PlacementOverlay doc={doc} depth={bgDepth} view={view} />
      )}

      {/* 立绘 2D 变换控件（变换选框 / 旋转缩放 / 接地点） */}
      {charOverlay &&
        activePlaceTool !== 'perspective' &&
        activePlaceTool !== 'mesh' &&
        activePlaceTool !== 'depth' &&
        activePlaceTool !== 'region' && (
        <svg className="pointer-events-none absolute inset-0 w-full h-full overflow-visible">
          <rect
            x={charOverlay.minX}
            y={charOverlay.minY}
            width={Math.max(8, charOverlay.maxX - charOverlay.minX)}
            height={Math.max(8, charOverlay.maxY - charOverlay.minY)}
            rx={6}
            fill="none"
            stroke="var(--primary)"
            strokeOpacity={0.62}
            strokeWidth={1.6}
            strokeDasharray="6 5"
          />
          <line
            x1={(charOverlay.minX + charOverlay.maxX) / 2}
            y1={charOverlay.minY}
            x2={charOverlay.rotateHandle.x}
            y2={charOverlay.rotateHandle.y}
            stroke="var(--primary)"
            strokeWidth={1.5}
          />
          <circle
            cx={charOverlay.rotateHandle.x}
            cy={charOverlay.rotateHandle.y}
            r={7}
            fill="var(--surface-container)"
            stroke="var(--primary)"
            strokeWidth={2}
          />
          <circle
            cx={charOverlay.maxX}
            cy={charOverlay.maxY}
            r={8}
            fill="var(--surface-container)"
            stroke="var(--primary)"
            strokeWidth={2.5}
          />
          <g transform={`translate(${charOverlay.ground.x} ${charOverlay.ground.y})`}>
            {activePlaceTool === 'ground' && (
              <circle r={14} fill="var(--primary)" fillOpacity={0.22} stroke="var(--primary)" strokeWidth={1.6} />
            )}
            <circle r={5.5} fill="var(--primary)" stroke="#fff" strokeWidth={1.8} />
          </g>
        </svg>
      )}

      {/* 「融合」页面专属 2D 光源编辑器（以相机为基准平滑拖拽） */}
      {pane === 'fusion' && viewMode === 'composite' && <LightOverlay view={view} viewport={viewport} />}

      {/* 「后期 → 调色 → 局部」页面专属局部调整蒙版画布控件（椭圆 / 线性渐变 / 画笔） */}
      {pane === 'post' && postTab === 'grade' && gradeTab === 'local' && viewMode === 'composite' && (
        <MaskGizmo view={view} passThrough={spaceHeld} />
      )}

      {/* 「后期 → 后处理」对焦点十字标记 */}
      {focusMarker && (
        <svg className="pointer-events-none absolute inset-0 w-full h-full overflow-visible z-10">
          <g transform={`translate(${focusMarker.x} ${focusMarker.y})`} stroke="var(--primary)" fill="none">
            <circle r={12} strokeWidth={1.8} />
            <line x1={-18} y1={0} x2={-7} y2={0} strokeWidth={1.6} />
            <line x1={7} y1={0} x2={18} y2={0} strokeWidth={1.6} />
            <line x1={0} y1={-18} x2={0} y2={-7} strokeWidth={1.6} />
            <line x1={0} y1={7} x2={0} y2={18} strokeWidth={1.6} />
          </g>
        </svg>
      )}

      {/* 3D 视口交互层（按当前页面自动切换专属 3D 控件） */}
      {viewMode === 'view3d' && scene3dState && (
        <View3DOverlay
          editorMode={pane === 'place' ? 'place' : pane === 'fusion' ? 'fusion' : 'inspect'}
          layout={scene3dState.layout}
          projection={scene3dState.projection}
          cameraView={cameraView}
          showPip={showPip}
          onSelectPreset={handle3dPreset}
          onTogglePip={() => setShowPip((v) => !v)}
        />
      )}

      {/* 深度模式：等深白线上的小数字距离标注 */}
      {viewMode === 'depth' && screenContourLabels.length > 0 && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden z-10">
          {screenContourLabels.map((lb) => (
            <span
              key={lb.key}
              className="absolute mono select-none rounded-full px-1.5 py-[2px] text-[10px] leading-none font-semibold tracking-tight"
              style={{
                left: lb.x,
                top: lb.y,
                transform: 'translate(-50%, -50%)',
                background: lb.major ? 'rgba(10, 14, 22, 0.76)' : 'rgba(10, 14, 22, 0.6)',
                color: lb.major ? '#e0f7ff' : 'rgba(224, 247, 255, 0.85)',
                border: lb.major ? '1px solid rgba(217, 245, 255, 0.55)' : '1px solid rgba(217, 245, 255, 0.3)',
                boxShadow: '0 1px 4px rgba(0, 0, 0, 0.45)',
              }}
            >
              {lb.text}
            </span>
          ))}
        </div>
      )}

      {/* 深度模式色带 HUD */}
      {viewMode === 'depth' && doc.background && bgDepth && (
        <div className="pointer-events-none absolute bottom-20 left-1/2 -translate-x-1/2 w-96 px-4 py-2.5 rounded-2xl md-glass shadow-xl">
          <div className="flex justify-between text-xs mb-1.5" style={{ color: 'var(--on-surface-variant)' }}>
            <span>远 · 等深线 1m / 2ⁿm</span>
            <span className="font-medium" style={{ color: 'var(--primary)' }}>
              {bgDepth.depthType === 'metric' ? `真实物理米制${depthIsLog ? ' · 对数' : ''}` : '相对深度'}
            </span>
            <span>近</span>
          </div>
          <div
            className="h-3 rounded-full"
            style={{
              background: colormapCssGradient(depthColormap),
            }}
          />
          <div className="flex justify-between text-xs mono mt-1.5">
            {zTicks.map((z, i) => (
              <span key={i}>{z.toFixed(2)} m</span>
            ))}
          </div>
        </div>
      )}

      {/* 深度/法线悬停测距浮标 */}
      {probe && (
        <div
          className="pointer-events-none absolute px-3.5 py-2 rounded-2xl md-glass shadow-xl text-[13px] mono flex items-center gap-2.5 z-20"
          style={{
            left: Math.min(probe.x + 16, Math.max(8, viewport.width - 210)),
            top: Math.min(probe.y + 16, Math.max(8, viewport.height - 68)),
          }}
        >
          <span
            className="w-3.5 h-3.5 rounded-full border border-white/50 shrink-0"
            style={{
              background: `rgb(${Math.round((probe.normal[0] * 0.5 + 0.5) * 255)}, ${Math.round((probe.normal[1] * 0.5 + 0.5) * 255)}, ${Math.round((probe.normal[2] * 0.5 + 0.5) * 255)})`,
            }}
          />
          <div>
            <div className="font-semibold" style={{ color: 'var(--primary)' }}>
              {probe.sky ? '天空 / ∞' : `${probe.zMeters.toFixed(2)} m`}
            </div>
            <div className="text-[11.5px]" style={{ color: 'var(--on-surface-variant)' }}>
              N ({probe.normal[0].toFixed(2)}, {probe.normal[1].toFixed(2)}, {probe.normal[2].toFixed(2)})
            </div>
          </div>
        </div>
      )}

      {/* 拖拽导入高亮框 */}
      {dragOver && (
        <div
          className="pointer-events-none absolute inset-4 rounded-2xl border-2 border-dashed flex items-center justify-center z-30"
          style={{
            borderColor: 'var(--primary)',
            background: 'color-mix(in srgb, var(--primary-container) 30%, transparent)',
          }}
        >
          <div className="md-glass px-5 py-2.5 rounded-full text-base font-medium">松开即可导入背景照片或透明立绘</div>
        </div>
      )}
    </div>
  )
}
