<p align="center">
  <img src="public/icon.png" width="160" alt="Anime2Rel">
</p>

<h1 align="center">Anime2Rel</h1>

<p align="center">在浏览器本地把二次元立绘融入真实照片</p>

<p align="center">
  <a href="LICENSE">GPL-3.0</a> ·
  <a href="THIRD_PARTY_NOTICES.txt">第三方依赖声明</a>
</p>

---

把立绘直接贴到照片上，一眼就能看出是贴上去的：光从哪边来对不上，颜色比周围鲜艳，边缘太锐利，该被前景挡住的地方也没有挡住。

Anime2Rel 在浏览器本地估计照片的绝对米制深度、法线与视场角，自动分析场景光源，再按立绘所处的真实空间位置重新打光、匹配色彩与噪点，并叠加物理景深、阴影、前景遮挡、背景重光照和电影调色，让二次元立绘自然融入真实照片。这种作品通常称为“溶图”（Anime in Real）。

所有推理与渲染都在浏览器本地完成，图片不会上传到任何服务器。

**单图重光照实验** · [研发记录与复现步骤](docs/relighting/README.md) · [离线对比画册](docs/relighting/index.html)
下载仓库后直接用浏览器打开 `docs/relighting/index.html`。可以拖动分界线比较旧版和新版，查看受光分析图，或隐藏人物只看她留在环境里的痕迹。

## 特性

- **本地物理深度与法线**：默认使用 [MoGe-2 ViT-S Normal](https://huggingface.co/microsoft/moge-2-vits-normal)（并支持切换 Depth Anything V2 系列模型），在浏览器内通过 WebGPU（回退 WebAssembly）直接输出绝对米制深度、表面法线与视场角。纯静态网页，无后端依赖。
- **渐进式三级相机标定**：自动解析照片 EXIF 焦距并联合 MoGe-2 地面与垂直墙面法线估计重力姿态；支持拖拽地平线、轻量级 [fSpy](https://github.com/perarnia/fSpy) 两组正交消失点标定（含锁定焦距模式与 3× 放大镜）以及两点参考标尺修正全局米制尺度，并提供可拖拽的全息透视网格与深度感知参考方盒校验。
- **真实米制空间摆放**：立绘按物理距离与真实身高摆放，支持 2D / 3D 视口联动、接地点定位、四角透视变形、Catmull-Rom 网格变形以及多种前景遮挡模式。
- **照片日照** 从同一表面的明暗区域估计直射、遮挡和漫射底色。可以关闭太阳、移动日照、调整天光或手动标记同材质明暗对。低置信区域沿用原有的照度比值取代。
- **双向光照** 共享可见几何的光源空间投影，支持立绘局部受光、接地、环境遮蔽、反射色和可调粗糙度的地面倒影。支持写实、柔和与赛璐璐重光照。
- **物理后期与专业调色**：提供真实 `f-stop` 景深、点击对焦、大气雾、泛光、胶片红晕、色差、颗粒与色调映射，以及 Oklch 三色轮（Lift / Gamma / Gain）、分离色调、RGBA 曲线、8 色相 HSL、`.cube` 3D LUT 与 4 层混色层。
- **原图分辨率导出与工程持久化**：按背景原分辨率导出 PNG / JPEG / WebP（大图自动分块渲染）；支持 `.a2r` 工程文件读写与浏览器 IndexedDB 自动保存。
- **自由创意工作台**：Compact MD3 界面，无强制线性步骤锁定，内置香槟金胶片（默认）、中性暗灰、背景动态取色与晴空青蓝四套主题及深浅色模式。

## 工作流程

在起始页导入背景照片，点击「开始调整光照」。可稍后在「场景」添加带透明通道的立绘，也可以一开始就导入两张图并点击「开始溶图」。支持拖拽、粘贴和点击选择。

| 分区 | 内容 |
| --- | --- |
| **场景** | 更换背景与立绘，查看深度推理结果；提供「自动 / 地平线 / 消失点 / 标尺」标定模式与透视网格、参考方盒校验（场景页自动隐藏立绘以便干净标定）。 |
| **摆放** | 在 2D 画布或 3D 视图中调整立绘位置、米制距离与身高、接地点、四角透视与网格变形，以及前景遮挡方式。 |
| **融合** | 自动识别或手动增删太阳 / 点光源（2D 下以相机平面为基准稳定拖动），调整背景重光照、阴影、轮廓光、Light Wrap、色彩匹配与去白边。 |
| **后期** | 分为「后处理」与「调色」双页签：前者包含物理景深、雾效与光学后处理，后者包含基础调整、Oklch 色轮、分离色调、曲线、HSL、`.cube` LUT 与混色层。 |
| **设置** | 切换明暗模式与主题配色、深度模型与权重来源、WebGPU / WASM 推理后端与缓存管理，查阅开源许可或重新打开新手引导。 |

首次进入工作台会自动展示新手指引，之后可随时在「设置」中重新查看。右下角可一键按背景原分辨率导出成品，顶部胶囊栏支持快速保存 / 打开 `.a2r` 工程。

### 先调照片，再检查人物与环境

1. 在「融合 → 照片日照」切换「原光 / 关太阳 / 正午 / 黄昏」，用太阳的光源球改变方位。预设按相机标定后的地平线计算高度。手动设置光色或色温优先。
2. 展开「分解图和日照参数」查看哪里有可靠证据。树影残留时，点「手动取样」，在同一面、同一种材质上各点一处阳光和阴影，避开接缝与高光。可以恢复自动测光。大片棋盘格、不同色漆和过曝区会使分解失准。
3. 在「角色对环境的影响」切换「仅显示环境影响」，保留投影、遮蔽和反光。导出也会隐藏人物。地面倒影默认为零，适合在磨光地砖和积水上提高。识别到积水时，可在「背景光照」中限制反射范围。

单张图无法还原画外或被挡住的几何。小幅转动可迁移测得的阴影，大角度换光主要依靠深度图中可见的遮挡物。户外照片若仅有明暗证据，面板会提醒手动校准光向。

### 智能摆放与局部受光

新工程默认启用空间局部光照和接收实景投影。它们与智能摆放复用深度、法线和光源分析，无需额外模型推理。

1. 在「摆放 → 智能摆放」开启「点击地面自动摆放」。选好目标身高后点击地面，或用「预览全图候选」查看至多三个轮廓，点击编号确认。拖动立绘时保持身高，缺少米制标定时保留原大小。「显示可站立区域」可检查识别结果。台阶边界、桌面等区域仍需目视确认，截脚或水面场景可用「接地点」手动定位。
2. 「融合 → 立绘光照 → 空间局部光照」按人物周围的同类表面估计明暗和反射色，证据不足时回退到全局照明。
3. 同一区域的「接收实景投影」需要米制背景深度和有效光源，效果受「立绘重光照」强度影响。场景可对立绘投影，立绘向地面的投影单独控制。极细或缺乏深度的物体可能漏影。

新保存的 `.a2r` 文件使用 v4 格式，可打开 v2、v3 工程。候选、支撑图、局部光照网格和受影遮罩仅在运行时保留。

### 快捷键

| 按键 | 作用 |
| --- | --- |
| `Ctrl+Z` / `Ctrl+Shift+Z`（或 `Ctrl+Y`） | 撤销 / 重做 |
| `Ctrl+S` / `Ctrl+O` | 保存 / 打开 `.a2r` 工程文件 |
| `Ctrl+V` | 粘贴导入图片或 `.a2r` 工程 |
| 滚轮 / 按住空格或中键拖动 | 缩放 / 平移画布 |
| `\`（按住） | 前后效果对比 |

## 使用要求

- **浏览器**：推荐桌面版 Chrome 或 Edge 113+，以启用 WebGPU 渲染与深度推理；不支持 WebGPU 时自动回退至 WebGL2 与 WebAssembly。
- **素材**：立绘需自带透明背景（PNG / WebP），本项目不提供自动抠图功能。

## 本地运行

需要 Node.js 22.12+ 与 pnpm：

```sh
pnpm install
pnpm dev
```

常用命令：

```sh
pnpm typecheck   # TypeScript 类型检查
pnpm lint        # ESLint 检查
pnpm test        # Vitest 单元测试
pnpm build       # 生产构建（自动输出 dist/LICENSE.txt 与 dist/THIRD_PARTY_NOTICES.txt）
pnpm notices     # 重新生成仓库根目录 THIRD_PARTY_NOTICES.txt
```

### 深度模型权重

- **在线自动拉取（默认）**：首次使用时默认从魔搭 ModelScope 自动下载 `MoGe-2 ViT-S Normal`（FP16 约 67.4 MB，下载后永久缓存在浏览器中），也可在「设置 → 深度模型与推理引擎」中切换为 Hugging Face、本站自托管或 Depth Anything V2 系列模型。
- **本站自托管 / 本地重新导出**：仓库默认忽略 `public/models/`。如需自托管分片，可运行 `node scripts/fetch-models.mjs` 拉取，或安装 [uv](https://docs.astral.sh/uv/) 后通过 `uv run scripts/export-moge2-onnx.py` 从上游重新导出。

## 协议

本项目以 [GNU General Public License v3.0 或更新版本](LICENSE)（GPL-3.0-or-later）开源发布。

本项目使用的全部第三方依赖、字体与预训练模型权重声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)，主要包括：

- 深度模型 [MoGe-2 ViT-S Normal](https://huggingface.co/microsoft/moge-2-vits-normal)（CC-BY-NC-SA-4.0）与 [Depth Anything V2](https://github.com/DepthAnything/Depth-Anything-V2)（Apache-2.0）
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)（MIT）
- [three.js](https://threejs.org/)（MIT）
- [React Aria Components](https://react-spectrum.adobe.com/react-aria/)（Apache-2.0）
- [Material Color Utilities](https://github.com/material-foundation/material-color-utilities)（Apache-2.0）
- 字体 [Instrument Serif](https://github.com/Instrument/instrument-serif)（OFL-1.1）
