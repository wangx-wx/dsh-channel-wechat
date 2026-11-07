# 15 秒推广片剧本与生成 prompt

一条 15 秒、16:9、纯中文字幕、无人物露脸的推广片。用于 B 站 / YouTube / X / 仓库 README 等横屏场景。

- **主标题**：把电脑留在桌上，把 AI 装进微信
- **唯一信息**：人不在电脑前，活照样干
- **规格**：1920×1080 / 16:9 / 24fps / 15.0s / 无配音
- **总原则**：AI 只生成**环境与手**，所有中文界面 100% 来自真实截图后期合成。AI 视频模型生成中文 UI 会糊字乱码，这一点不要试图绕开。

**核心句的事实边界**：本插件运行在用户本机的 DeepSeek Harness 进程内，微信只是收发通道，电脑关机 / 合盖睡眠 / 断网即中断。所以全片不出现「电脑不用开」这类说法，改用「人不在电脑前」。第 3 镜末尾有一行诚实小字说明这一点。

---

## 一、时间码总表

| 镜 | 时间 | 时长 | 画面 | 生成/合成 |
|---|---|---|---|---|
| S1 | 0.0–3.0 | 3.0s | 夜间地铁，手在画面左下方握手机，屏幕是均匀冷白光面 | AI 生成 + 贴图 |
| S2 | 3.0–6.0 | 3.0s | 推近，手机斜置左侧，屏幕出现发出指令的绿色气泡 | AI 底板 + 贴图 |
| S3a | 6.0–8.0 | 2.0s | 屏幕顶部「对方正在输入」，审批卡滑入 | 贴图 |
| S3b | 8.0–8.9 | 0.9s | 插入：暗房间桌上开着的笔记本，屏幕虚化成冷光 | AI 生成 |
| S3c | 9.0–10.6 | 1.6s | 全屏切审批卡关键行放大 | 截图裁切 |
| S3d | 10.6–12.0 | 1.4s | 回到手机，回 `P11`，「已收到，正在继续。」 | 底板 + 贴图 |
| S4 | 12.0–15.0 | 3.0s | 深色底，绿色圆角 logo 浮现，CTA | 图形动画 |

**S3b 不配字幕**。0.9 秒的空画面 + 环境音抽掉，是全片最贵的一拍，别用字填满它。

---

## 二、风格基准 prompt（每段都带上）

**中文**

```
电影感产品广告，真实质感而非 3D 渲染。深青黑色调（接近 #0B1416），
唯一强光是手机/笔记本屏幕的冷白色发光，冷光打在手背与桌面形成细窄高光。
50mm 镜头，T1.8，浅景深，背景大散景。轻微胶片颗粒与高光晕染（halation），
低饱和，画面中不出现任何饱和色（绿色只在后期加）。
摄影机运动极缓慢、克制，只有一次呼吸感。24fps，16:9，4K。
画面内不得出现任何文字、汉字、图标、logo、二维码、人脸。
```

**English**

```
Cinematic product commercial, photorealistic, not a 3D render.
Deep cyan-black palette (#0B1416), the only strong light source is a cool-white
glowing phone/laptop screen; its spill creates thin highlights on skin and desk.
50mm lens, T1.8, shallow depth of field, heavy bokeh background.
Subtle film grain and halation, desaturated, no saturated color in frame
(green accent added in post only). Very slow, restrained camera movement,
single breathing motion. 24fps, 16:9, 4K.
No text, no Chinese characters, no icons, no logos, no QR codes, no human faces.
```

**通用负面提示词**

```
文字, 汉字, 中文字幕, 界面UI, 通知图标, logo, 水印, 人脸, 全身人物, 多余手指, 手指畸形,
6根手指, 手部变形, 屏幕反光里的倒影文字, 卡通, 3D渲染感, 过度饱和, 霓虹紫, 鬼影, 帧闪, 抖动, 变形
```

---

## 三、逐镜 prompt

### S1 · 地铁氛围（0.0–3.0）

**中文**

```
夜晚地铁车厢内，列车行驶中。画面左下方，一名乘客的右手竖握一部深色圆角智能手机，
只露出拇指、指节和一小段手背，不出现手臂以上的身体，不出现脸。
手机略微朝镜头倾斜 15°，屏幕平面清晰可见，屏幕是一整块均匀的冷白色发光面——
没有任何图标、文字、界面、通知，就像一块亮着的白板。
屏幕是画面唯一强光源，冷白光从下方打亮手指边缘和手背，皮肤有细微高光与毛孔质感。
背景是失焦的车窗与横向掠过的隧道灯带，形成缓慢移动的横向光带与散景光斑，深青黑色。
摄影机极缓慢向前推进（push-in），50mm，浅景深，双手只有极小幅度呼吸晃动。
```

**English**

```
Night subway car interior, train in motion. Lower-left of frame: a passenger's right hand
holds a dark rounded-rectangle smartphone upright; only the thumb, knuckles and part of
the back of the hand are visible — no arm, no body, no face. The phone tilts about 15°
toward the camera with its screen plane clearly visible. The screen is a single uniform
cool-white glowing surface — no icons, no text, no UI, no notifications, like a blank lit panel.
The screen is the only strong light source, its cool light rakes across the fingertips and
the back of the hand, revealing fine skin pores. Background: defocused train window with
horizontal tunnel light bands streaking past as slow-moving bokeh, deep cyan-black.
Camera: very slow push-in, 50mm, shallow DOF, tiny breathing sway.
```

### S2 / S3 底板 · 手机特写（3.0–12.0，复用同一段）

这是全片唯一必须做对的镜头，S2、S3a、S3d 都从它裁切。

**中文**

```
同一只手握同一部手机，裁到更近：手机占据画面左侧 45%，略微朝镜头倾斜 15°，
成一个可透视的四边形平面。右侧 55% 是干净的深青色暗部，只有极其微弱的背景光斑，
留出大面积负空间。屏幕仍是均匀冷白色发光面，无任何内容。
手指从屏幕下缘和右侧边缘轻轻覆上约 8% 的面积，指甲干净、无装饰。
屏幕冷光在指腹和指甲边缘形成一圈很细的高光。背景完全虚化，只有两个极暗的光点。
摄影机极缓慢地绕手机做 3–5° 的轻微环绕 + 微推，几乎不可察觉。
```

**English**

```
The same hand holding the same phone, tighter crop: the phone occupies the left 45% of
frame, tilted ~15° toward camera, its screen forming a clean trapezoid plane. The right 55%
is a clean deep-cyan dark area with only two very faint bokeh points — a large negative
space kept intentionally empty. The screen remains a uniform cool-white glowing surface
with no content. Fingers overlap the lower and right screen edges by about 8% of its area;
clean, unadorned fingernails. Cool screen light traces a thin highlight along the fingertips.
Background fully defocused. Camera: an almost imperceptible 3–5° arc plus micro push-in.
```

**生产要点**：先用文生视频拿到一张满意的构图帧，再以该帧做图生视频锁定起始画面；S1 与 S2 用同一张参考图起手，风格才不会漂。底板生成 8–10 秒，S2–S3 需要的 9 秒覆盖一次拿够。

### S3b · 笔记本插入（8.0–8.9）

**中文**

```
深夜室内，一张深色书桌。桌上有一台半开的笔记本电脑，屏幕亮着，但内容完全虚化成
一片柔和的冷白色发光矩形——看不清任何文字、界面或窗口。
屏幕光在桌面上铺开一小片冷白的矩形反光，桌面木纹在光里隐约可见。
房间其余部分接近全黑，只能看见桌沿和屏幕边缘的轮廓。
空气中悬浮着细微灰尘颗粒，被屏幕光从侧面照亮，缓慢浮动。
摄影机极缓慢横向平移（slider），35mm，大光圈，安静、克制、无人。
```

**English**

```
Late night interior, a dark desk. An open laptop sits on it, screen lit but its content
completely blurred into a soft cool-white glowing rectangle — no readable text, no UI,
no visible windows. The screen light lays a small cool-white rectangle of reflection on
the desk surface, faint wood grain visible inside it. The rest of the room is nearly black,
with only the desk edge and the laptop's silhouette. Fine dust motes float in the air,
lit from the side by the screen. Camera: very slow lateral slider move, 35mm, wide aperture.
Quiet, restrained, nobody present.
```

### S4 · 结尾（12.0–15.0）— 不用 AI 生成

图形动画，按仓库根目录 `icon.svg` 制作：

- 绿色 `#07C160` 圆角方块（圆角半径 = 边长的 22%），内含白色双气泡图形
- 从 92% 缩放 + 0% 透明度，在 0.5 秒内以 `ease-out` 淡入并归位到 100%
- 同帧起，右侧文字逐行上浮 8px 出现

---

## 四、整片 prompt（投石问路版）

单段 15 秒连续生成目前几乎必然在手部、屏幕、光影连贯上翻车。这份的用途是**快速看整体气质**，或给支持长镜头的模型试一次。它不承担成片，成片请用上面的分镜组。

**中文**

```
一条 15 秒的电影感产品短片，16:9。夜晚行驶的地铁车厢里，一只手在画面左下方握着手机，
手机屏幕是一整块冷白色发光面，屏幕光打亮手指。镜头缓慢推近。随后画面切到极暗的房间里
一张书桌上开着的笔记本电脑，屏幕内容虚化成一片冷光，尘埃在光里浮动。最后淡出到深色背景。
深青黑色调，冷白单光源，低饱和，胶片颗粒，浅景深，完全无人脸、无文字、无界面、无logo。
```

**English**

```
A 15-second cinematic product film, 16:9. Inside a moving subway car at night, a hand holds
a phone in the lower-left of frame; the phone's screen is a single cool-white glowing blank
surface that lights the fingers. The camera slowly pushes in. Cut to a nearly dark room where
an open laptop sits on a desk, its screen content blurred into a soft cool glow with dust
motes drifting through the light. Fade to a dark background.
Deep cyan-black palette, one cool-white source, desaturated, film grain, shallow depth of field.
No faces, no text, no UI, no logos, anywhere.
```

---

## 五、字幕表

纯中文，白色 + 单关键词染 `#07C160`。字体建议思源黑体 / 苹方，Regular + Medium 两档，字重差只用在关键词上。字幕基线固定在画面右侧留白区的垂直中线偏上，左对齐。

| 时间 | 文案 | 关键词着色 | 备注 |
|---|---|---|---|
| 0.4–2.8 | 把电脑留在桌上 | 无 | 主标题，最大字号 |
| 3.2–5.8 | 把 AI 装进微信 | **微信** | 与绿色气泡同时出现 |
| 6.3–8.0 | 它要动你的文件，会先问你 | **先问你** | 审批卡滑入同帧 |
| 8.0–8.9 | —— | —— | 无字幕，留空 |
| 9.0–10.6 | 回一个编号 | 无 | 全屏卡关键行 |
| 10.6–12.0 | 它接着干 | **接着干** | 与「已收到」同帧 |
| 11.1–12.0 | 电脑需保持开机（右下角，24px 灰色 60%） | 无 | 诚实小字，与其他字幕不同区 |
| 12.4–15.0 | **GitHub 搜 dsh-channel-wechat** / `npm i dsh-channel-wechat` | 无 | 主 CTA 32px / 副行 20px 等宽 |

绿色全片只出现 4 次：3 处关键词 + 结尾 logo。不要在字幕里多加绿。

---

## 六、声音

| 元素 | 做法 |
|---|---|
| BGM | 90–100 BPM，低频脉冲 + 单一合成器长音，2.0s 进入，15.0s 收 |
| 环境音 | 地铁低频轰鸣 + 铁轨规律「咔嗒」，0–8.0s |
| 转场 | 8.0s 处 150ms 内把环境音拉到 -30dB，只留笔记本风扇与房间底噪；10.6s 起缓慢回场到 -18dB |
| 提示音 | 3.0s 气泡音（轻）；10.6s 回复到达（略响）；用中性 synth blip，**不要用微信原版提示音** |
| 结尾 | 12.0s 起保留一条高音长音，logo 落位时一声 airy hit，其余全部收掉 |

---

## 七、后期合成步骤（S1 屏幕贴图）

1. **裁图**：`docs/assets/wechat-chat.jpg` 与 `docs/assets/approval-card.jpg` 都裁掉顶部状态栏（时间 / `2.34 KB/s` / 电量那一条），保留「微信ClawBot AI」标题栏。真实路径 `D:\workspace\coding\...` 保留，不含用户名或内网信息。
2. **四角跟踪**：对手机屏幕四个角做 corner pin，贴合 S1/S2 的透视平面。屏幕边缘被手指覆盖的部分，把手指抠到上层遮罩或反向 mask。
3. **色光匹配**：截图整体降 5–8% 亮度、加一点冷青偏色，叠加一层低透明度屏幕反光，避免贴图「浮」在画面上。
4. **运动**：贴图层跟随底板的推镜做相同缩放，加 1–2 帧运动模糊；截图内部再做一个 0.3s 的轻微上滑，模拟真实界面进入。
5. **S3c 全屏卡**：从 `approval-card.jpg` 裁出「🔒 需要权限确认 / 工具 / 回复：P11」这几行，做 1.6 秒、105% 的缓推全屏版。
6. **S3d 回复**：在底板手机上贴一条新的绿色气泡 `P11` 和白色气泡「已收到，正在继续。」，从右侧滑入。

**素材清单**

| 素材 | 来源 |
|---|---|
| 微信对话截图 | `docs/assets/wechat-chat.jpg`（裁状态栏） |
| 审批卡截图 | `docs/assets/approval-card.jpg`（裁状态栏） |
| S1 地铁底板 | AI 生成 |
| S2/S3 手机特写底板 | AI 生成（图生视频锁帧） |
| S3b 笔记本插入 | AI 生成 |
| S4 logo + 文字 | 按仓库根目录 `icon.svg` 制作 |

---

## 八、已知风险与退路

**手部崩坏**：AI 生成握手机的手成功率不稳定。退路一（推荐）：只露拇指和两根手指，手掌出画，可选范围大得多。退路二：完全去掉手，让手机立在暗背景里做产品镜头，S1 改成「地铁车窗的横向光带空镜」，情绪不变。

**屏幕跟踪失败**：如果透视拟合对不上，直接放弃贴图，把手机屏幕保持为虚化发光面，所有信息交给 S3c 的 1.6 秒全屏真实截图承担。这版信息仍然完整，只是少了「真实感」。
