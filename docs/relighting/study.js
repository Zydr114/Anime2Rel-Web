/* 本地文件可直接打开。图像均为引擎导出或原始输入，左右图只做裁切和等比缩放。 */
'use strict'
const catalog = window.framesByScene
const labels = {
  input:'背景原图',off:'关闭太阳',noon:'正午',sunset:'黄昏',char:'原光 · 人物',echo:'原光 · 留下影响',
  'sunset-char':'黄昏 · 人物','sunset-echo':'黄昏 · 留下影响','echo-empty':'原光 · 同焦空场',
  'sunset-echo-empty':'黄昏 · 同焦空场','west-echo-empty':'侧光 · 同焦空场','off-echo-empty':'关太阳 · 同焦空场',
  'old-off':'旧版 · 关闭太阳','old-char':'旧版 · 原光人物','old-west':'旧版 · 侧光','old-west-char':'旧版 · 侧光人物',
  'west-char':'侧光 · 人物',west:'侧光','west-echo':'侧光 · 留下影响',
  'tilt6':'方位转动 6°','tilt15':'方位转动 15°','tilt-15':'方位转动 −15°','tilt15-char':'转动 15° · 人物',
  'sunset-echo-dry':'黄昏 · 关闭倒影','sunset-char-dry':'黄昏 · 无倒影人物',
  'char-bank':'岸边 · 限定积水','char-bank-whole':'岸边 · 整面倒影',
  'char-flat':'原光 · 无表面回光','sunset-char-flat':'黄昏 · 无表面回光',
  'sunset-echo-solo':'黄昏 · 只留投影和接触','off-echo-solo':'关太阳 · 只留接触',
  'off-echo':'关太阳 · 仅环境影响','off-char':'关太阳 · 人物','noon-char':'正午 · 人物',
  'beam-char':'窗边 · 左侧','edge-char':'窗边 · 右移','char-dry':'人物 · 关闭倒影','echo-dry':'环境影响 · 关闭倒影',
  'echo-solo':'只留投影和接触',visibility:'分析 · 日照可见率',confidence:'分析 · 退光权重',
  occlusion:'分析 · 环境遮蔽',bounce:'分析 · 邻面反射色',puddles:'分析 · 积水区域',window:'分析 · 窗口证据',
  solar1:'试验 · 水面没换光',rough1:'试验 · 单一涂层',motion1:'试验 · 迁移重影',
  surface5:'试验 · 电线残影',diag3:'试验 · 墙面条纹',light1:'试验 · 窗格残留',
  opens1:'试验 · 窗口断层',racket1:'试验 · 亮斑',E4:'试验 · 单色恢复',texture1:'试验 · 误消地砖',
  'influence-v12a-gloss':'试验 · 单一脚深','influence-v12h-gloss':'试验 · 分脚校正',
}
const maps = {
  visibility:'亮区表示直射可达，暗区表示被挡，藏蓝色表示缺乏证据。它只描述原片，不是材质底色。',
  confidence:'越亮，渲染器越依赖同材质明暗对。黑色区域保留照度比值法。白色不代表已知真值。',
  occlusion:'深色表示周围几何限制了环境光。这一层在关太阳后仍会保留。',
  bounce:'按邻近表面估计的反射色，显示时提亮。实际贡献还取决于位置、光向与遮挡。',
  puddles:'青色区域有积水反射证据。砂砾岛和干地会降低倒影强度。低分辨率分析图在着色时会按原图细化。',
  window:'白色表示窗外天光可能从这里进入。最终渲染还会检查原始亮度、颜色和法线，以保留暗窗框。',
}
const off = ['旧版与本版退光','old-off','off','左右都关闭分析得到的太阳。比较同一块材质上原来明亮和背阴的两侧，也留意阴影边缘的细节损失。']
const day = ['正午与黄昏','noon','sunset','沿当前方位把太阳相对地面的仰角从 66° 调到 9°。同时改变受光、可见几何投影和天光。']
const west = ['同一侧光下的两版','old-west','west','固定相机方位角 +65°、仰角 13°、颜色、光强和环境倍率。此组同时体现退光和新投影的变化。']
const sceneData = {
  rain:['雨后江岸','雨停之后','红伞、黄靴和云都在水里。先把分界线向左拉，再切到「只看倒影」。',[
    ['从原片到黄昏','input','sunset-char','看天空与水里同一片云的颜色，再看黄靴与倒影的交点。河面远处仍有原来的高光。',33],
    ['只看倒影','sunset-echo-empty','sunset-echo','这里两边都隐藏了人物。把分界线拉到最左，水中会出现完整的红伞、裙摆和抬起的脚。',25],
    ['让人物消失','sunset-char','sunset-echo','只改变相机是否看见人物。倒影仍从同一张受光后的立绘采样。',18],
    ['水洼与干地','char-bank-whole','char-bank','人物移到岸边。看画面下方，右图的红伞倒影在干燥的石粒处断开。',36],
    ['积水区域图','input','puddles',maps.puddles],
    ['修正水面色温','solar1','sunset-char','早期天空已暖，水面仍蓝。现在沿反射方向估计天空颜色，保留照片中云层的亮暗。']
  ]],
  corner:['红墙转角','从路面到墙上','同一片树影穿过浅色灰泥、红漆和路沿。低角度侧光把人物的影子折到墙上。',[
    ['人物在墙上留影','sunset-echo-empty','sunset-echo','只看环境。长影在地面、墙脚和垂直墙面转折，头和手的轮廓仍可辨认。',29],
    ['让人物消失','sunset-char','sunset-echo','墙上的影子有独立的接收面。墙头仍有小块孤立叶影，单图深度不够准确。',72],
    off,['分开恢复两种漆','rough1','off','看红墙被旧树影覆盖的部分、残留的掉漆点和画面下缘的白线。'],day,west
  ]],
  court:['石灰庭院','关掉正午的太阳','检验墙面、铺地和花盆。阴影应该褪去，石缝、排水口和墙根遮蔽应该留在原处。',[
    ['原片与退光底图','input','off','地面两处同材质采样的亮度差从原片 3.09 档降到 0.02 档。墙角仍然更暗，局部有过度平滑。'],
    off,day,['移动树影','input','tilt15','转动方位后检查叶影的位置。画外树冠的高度来自距离先验，只适合小角度。'],
    ['修正排水口重影','motion1','tilt15','放大地面右侧的排水口。早期版本把深色物体一起平移，现在先排除不符合光色的局部。',62],
    ['黄昏人物与空影','sunset-char','sunset-echo','靠近脚底的接触遮蔽和向右延伸的影子各自计算。',28],
    ['日照与退光权重','visibility','confidence',maps.visibility+' '+maps.confidence]
  ]],
  lane:['坡道街巷','沿坡道落下的光','路面有大块建筑投影，也有不足数像素宽的电线影。旧影消退后，再看远山、云层和建筑的层次。',[
    off,day,['黄昏人物与空影','sunset-char','sunset-echo','侧逆光下人物面部靠环境光填充。地面已在楼影里时，人物新投影会减弱。',31],
    ['修复电线残影','surface5','off','放大道路中间三条细斜线。早期纹理补偿把一部分电线影又写回了路面。',40],
    west,['邻面给人物的回光','sunset-char-flat','sunset-char','仅切换来自周围受光表面的回光。对比脸侧与上衣暗部，变化幅度比改变太阳小。',45]
  ]],
  loft:['窗边木地板','窗格退去，木纹留下','光跨过墙角照到木地板。人物下蹲时，观察鞋底、衣摆与触地的手指。',[
    ['原片与退光底图','input','off','比较窗格、植物投影和地板纹理。平缓区域保留约 69% 的中频对比度，硬影边界更容易损失木纹。'],
    off,['人物穿过窗光','beam-char','edge-char','固定光照和人物高度，仅将人物从左侧移到窗光边缘。两张图请分别切至全幅查看。',100],
    ['关太阳后的接触','off-echo-empty','off-echo','两图均关闭太阳、隐藏人物，保持相同对焦。放大下方两只鞋和右方手指附近的暗部。',32],
    ['修正鞋底与倒影','influence-v12a-gloss','influence-v12h-gloss','额外的光滑地面压力测试。放大鞋底，比较统一深度与逐脚拟合。此组独立于默认木地面效果。',48],
    ['修正墙面条纹','diag3','tilt-15','同向转动 −15°。左图曾将墙自身误判成遮挡物，右图用光源视角的几何重新比较。'],
    ['消除窗格残留','light1','west','在同一侧光下，查看原来窗格的位置及墙根。原片高光不再决定重建区域的亮部压缩。']
  ]],
  bridge:['林间木桥','栏杆给出的太阳方向','利用多根立柱和木板上的投影校准日照。这里两版都启用局部地面法线。',[
    ['校准人物投影','old-char','char','先看脚底向哪里投影，再看左侧栏杆的影线。对同一张桥面测得的方向一致性，并不代表真实太阳真值。',43],
    ['只看人物投影','echo-empty','echo','人体投影与栏杆影重叠时，只应扣除还能到达桥面的光。远处细杆仍有漏影。',40],
    ['正午与反向侧光','noon','west','对照左右栏杆穿过木板的影子。深度图中的细杆由可见柱脚、梁和原影约束补全。'],
    ['转动 15°','char','tilt15-char','检查人物与栏杆的投影是否一起转动。小角度会保留一部分照片测得的遮挡。'],
    off,west
  ]],
  gallery:['海边车站','空站里的一道倒影','阴天的大窗提供宽天光。地面倒影手动开到 100%，粗糙度 15%。',[
    ['空场与人物倒影','echo-empty','echo','两边都没有人物本体。看右图鞋尖下的倒影、砖缝，以及逐渐变模糊的上身。',30],
    ['让人物消失','char','echo','观察鞋底附近倒影的起点，再检查落在地面上的阴影和玻璃窗框。',23],
    ['只切换地面倒影','char-dry','char','原光、角色、接触阴影和回光都不变，只打开反射。'],
    ['窗口证据','input','window',maps.window],
    ['窗外与室内换光','input','sunset-char','黄昏预设为宽天光加入定向照明。车站没有可量的原始硬阴影，太阳方向只是估计。'],
    ['消除窗边白洞','opens1','sunset','低分辨率开口不应切断窗外的景物。结合亮度与方向重新判断玻璃、窗框和室内。']
  ]],
  tennis:['双色球场','横跨两种涂料的树影','叶片影子从蓝色场地延伸到绿地。部分阴影的红通道已经接近零。',[
    ['原片与退光底图','input','off','看树影怎样穿过白线，以及白线能否连贯。浓影中的部分细节已经丢失，补偿区偏平。'],
    ['抑制反向亮斑','racket1','off','单纯放大暗通道，会把深蓝阴影翻成亮斑。现在用同一涂层的亮端约束黑位颜色。'],
    ['恢复第二种涂层','E4','off','第一轮只修正了蓝场。看白线右侧的绿地，以及横向细白线的连续性。',68],
    ['侧光下接球','old-west-char','west-char','比较落在蓝地和绿地上的两脚、细球拍与影子的方向。拍网的半透明细节仍有限。',35],
    ['跨步剪影','west-echo-empty','west-echo','观察向左延伸的投影。分腿姿势和球拍轮廓来自透明立绘。',26],
    ['找出原影','input','visibility',maps.visibility]
  ]],
  arcade:['棋盘长廊','哪些暗块应该保留','这组是反例。地砖的黑白交替属于材质，在漫射天光下也应该存在。',[
    ['纠正误消的地砖','texture1','off','早期算法把地砖当成投影。现在检查交叉点的明暗顺序，证据不足时放弃直接分解。'],
    ['输入与关太阳','input','off','没有可靠的同材质直射证据。检查明暗砖和接缝是否保留。'],day,
    ['只看环境影响','echo-empty','echo','没有镜面倒影，柔光下的环境遮蔽和鞋底接触会更轻微。',24],
    ['遮蔽和反射色','occlusion','bounce',maps.occlusion+' '+maps.bounce]
  ]]
}
const $ = id => document.getElementById(id)
const order = Object.keys(sceneData)
const pad = i => String(i).padStart(2, '0')
const fromBundle = document.documentElement.hasAttribute('data-projects')
let current
const pairButtons = () => Array.from($('pairs').children)
const file = key => key === 'input' ? 'inputs/' + current + '.webp' : 'frames/' + current + '/' + key + '.webp'

function ratio(raw) {
  const value = Math.max(0, Math.min(100, +raw))
  $('split').value = value
  $('canvas').style.setProperty('--split', value + '%')
  $('labelA').style.visibility = value < 9 ? 'hidden' : 'visible'
  $('labelB').style.visibility = value > 91 ? 'hidden' : 'visible'
  $('bar').hidden = value === 0 || value === 100
  document.querySelectorAll('[data-ratio]').forEach(el => el.setAttribute('aria-pressed', value === +el.dataset.ratio))
}
function zoom(n, x = 50, y = 50) {
  const canvas = $('canvas')
  canvas.style.setProperty('--scale', n)
  canvas.style.setProperty('--center', x + '% ' + y + '%')
  $('minus').hidden = n === 1
  $('enlarge').textContent = n === 1 ? '放大 2×' : '还原'
}
function compare(a, b, split, pair = -1) {
  $('loadError').hidden = true
  const preset = sceneData[current][3][pair]
  pairButtons().forEach((el, i) => el.setAttribute('aria-pressed', pair === i))
  $('description').textContent = preset?.[3] ?? ([maps[a], maps[b]].filter(Boolean).join(' ') || '左右下拉框可独立选择。用「只看 A」和「只看 B」看完整画面。')
  for (const [side, key] of [['A',a], ['B',b]]) {
    const img = $('pic' + side)
    img.onerror = () => { $('loadError').hidden = false }
    img.src = file(key)
    img.alt = sceneData[current][0] + ' · ' + labels[key]
    $('open' + side).href = file(key)
    $('label' + side).textContent = side + '　' + labels[key]
    $(side.toLowerCase()).value = key
  }
  ratio(split ?? 50)
}
function choose(index) {
  const [, a, b, , split] = sceneData[current][3][index]
  zoom(1)
  if (a === 'influence-v12a-gloss') zoom(4, 47, 84)
  compare(a, b, split, index)
}
function selectScene(name, scroll) {
  current = name
  const [brief, title, story, pairs] = sceneData[name]
  const data = catalog[name]
  document.title = brief + ' · Anime2Rel 重光照'
  $('sceneIndex').textContent = 'SCENE   ' + pad(order.indexOf(name) + 1) + '   /   ' + pad(order.length)
  $('sceneTitle').textContent = title
  $('intro').textContent = story
  $('field').textContent = data.stops ? '估计明暗差 ' + data.stops.toFixed(2) + ' 档　·　退光加权覆盖 ' + Math.round(data.coverage * 100) + '%' :
    name === 'gallery' ? '采用窗口天光估计　·　未分离硬影' : '直射证据不足　·　保留原有照度比值法'
  $('orig').href = file('input')
  $('cutout').href = 'inputs/' + data.actor
  if (fromBundle) {
    $('project').href = 'examples.local/' + name + '.a2r'
    $('project').download = name + '.a2r'
    $('project').hidden = false
  }
  const keys = ['input', ...Object.keys(data.frames)]
  for (const el of [$('a'),$('b')]) {
    el.replaceChildren(...keys.map(k => new Option(labels[k], k)))
  }
  $('pairs').replaceChildren(...pairs.map(([label], i) => {
    const b = document.createElement('button')
    b.textContent = label
    b.onclick = () => choose(i)
    return b
  }))
  Array.from($('film').children).forEach((button, i) => {
    const active = order[i] === name
    button.setAttribute('aria-pressed', active)
    if (active) {
      const parent = $('film')
      parent.scrollLeft = button.offsetLeft - parent.offsetLeft - (parent.clientWidth - button.clientWidth) / 2
    }
  })
  choose(0)
  if (scroll && window.innerWidth < 961) $('film').scrollIntoView({block:'start'})
}
function syncScene(scroll) {
  const hash = location.hash.slice(1)
  if (order.includes(hash)) selectScene(hash, scroll)
  else if (!current) selectScene(order[0])
}
order.forEach((key, i) => {
  const button = document.createElement('button')
  const thumb = new Image()
  thumb.src = 'frames/' + key + '/thumb.webp'
  thumb.alt = ''
  const tag = document.createElement('span')
  const index = document.createElement('small')
  index.textContent = pad(i + 1)
  tag.append(index, sceneData[key][0])
  button.append(thumb, tag)
  button.onclick = () => {
    if (location.hash === '#' + key) selectScene(key)
    else location.hash = key
  }
  $('film').append(button)
})
window.addEventListener('hashchange', () => syncScene(true))
syncScene(false)
for (const id of ['a', 'b']) $(id).onchange = () => compare($('a').value, $('b').value, 50)
$('swap').onclick = () => compare($('b').value, $('a').value, 100 - $('split').value)
$('split').oninput = e => ratio(e.target.value)
document.querySelectorAll('[data-ratio]').forEach(el => { el.onclick = () => ratio(el.dataset.ratio) })
$('split').ondblclick = event => {
  const rect = $('canvas').getBoundingClientRect()
  zoom($('minus').hidden ? 3 : 1, 100 * (event.clientX - rect.x) / rect.width, 100 * (event.clientY - rect.y) / rect.height)
}
$('enlarge').onclick = () => zoom($('minus').hidden ? 2 : 1)
$('minus').onclick = () => zoom(1)
if (!document.fullscreenEnabled) $('screen').hidden = true
$('screen').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.querySelector('.display').requestFullscreen()
document.onfullscreenchange = () => { $('screen').textContent = document.fullscreenElement ? '退出全屏' : '全屏' }
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') zoom(1)
})
for (const id of ['back', 'resultsLink']) $(id).onclick = e => {
  e.preventDefault()
  $(id === 'back' ? 'film' : 'evidence').scrollIntoView()
}
