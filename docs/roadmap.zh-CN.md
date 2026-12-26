# Galaxy Explorer — 后续开发计划

> 与 `design.zh-CN.md`、`architecture.zh-CN.md` 配套。英文版：`docs/roadmap.md`。

垂直切片已经能端到端游玩（飞行 → 扫描 → 跳跃 → 着陆 → 挖掘 → 分析 → 研究/交易 → 存读档），但代码审计发现**广度跑在了深度前面**：若干模块属性、技能加成和科技能力只参与计算与展示，却从未被玩法消费；14 个任务中有 2 个没有任何解锁入口；主线谜团推进到终点后没有结局。本计划按“先兑现已有承诺、再补玩法闭环、最后扩展深度”的顺序安排后续工作。

## 总体原则

1. **先兑现承诺**：已经出现在界面和商店里的数值、任务和功能必须先真正生效，再加新系统。
2. **不设工期，按依赖排序**：按阶段 0 → 5 推进，每个阶段都能独立游玩、独立验证、独立提交。
3. **小步提交，门禁全绿**：每个阶段拆成可单独回滚的小提交；阶段结束必须通过 `npm test`、`npm run check` 和真实浏览器 `npm run test:browser`。
4. **保持分层**：玩法规则写在 `src/sim` 且不访问 DOM，方便 Node 无头测试；UI 只调用模拟接口并渲染结果。
5. **新机制必配测试**：模拟层测试 + 内容/i18n 校验 + 涉及面板按钮的 jsdom 测试 + 涉及渲染/指针行为的浏览器冒烟测试。

---

## 阶段 0 — 工程地基、任务可达性与防死数据护栏（已完成）

| 事项 | 具体改动 | 验收标准 |
| --- | --- | --- |
| 跨平台 `npm run check` | 把 POSIX `for $(find ...)` 换成 `scripts/check.mjs`（Node `fs` 遍历 + `node --check`），Windows 本地和 CI 用同一脚本 | 本机 Windows 与 Ubuntu CI 上 `npm run check` 均通过 |
| 接通 2 个孤儿任务 | `q_derelict` 与 `q_ashenSalvage` 不在 `newGame` 初始解锁、对话/事件 `effects.quest`、任何任务的 `rewards.unlockQuest` 里，玩家永远无法在任务面板接到。用已有任务奖励或已有对话选项补上入口 | 两个任务都能在任务面板出现、接受并完成 |
| 内容静态校验护栏 | 扩展 `tests/test_content.mjs`：① 每个任务都有解锁来源，且从初始解锁任务出发 BFS 可达；② 模块每个 `stats` 键都被 `ShipSystem.recompute` 识别且有玩法消费点 | 向测试夹具注入假孤儿任务或死属性键时，测试会失败 |
| 文档与 README 对齐 | 同步 README（中/英）、`design.md`、`architecture.md` 里的数量与数据包（57 模块、14 任务、28 文物、15 事件、123 测试） | 文档数字与 `data/*.json` 及 `npm test` 一致 |

---

## 阶段 1 — 数值兑现：模块、技能、科技与跳跃蓄力（已完成）

### 1.1 模块属性与派生统计消费（已完成）

> 阶段 0 的模块属性消费豁免清单已清零（`chargeTime` 已由 §1.4 跳跃蓄力消费，`burnEfficiency` 接入跳跃燃料经济性）。AI `automation > 1`（高于初始的基础船载智能）即可解锁批量分析。

- **船体自动修复（`hullRegen`）**：`Game._tick` 不再手写回盾，改为调用 `state.shipSystem.recharge(dt)`。`recharge` 早已定义（含 `hullRegen`）却从未被调用，导致装甲 `regen` 和 `repair` 技能完全无效。修复后护盾回复行为保持不变。
- **模块 `*Assist` 属性**：`miningAssist`、`scanAssist`、`combatAssist`、`researchAssist`、`translationAssist`、`archAssist` 是乘区（数据里 `1` 为基准、`1.4` 为一阶增强）。在 `ShipSystem.recompute` 中乘进 `miningYield`、扫描速度、武器伤害/射速、`research`、`translation` 和 `analysis`，而不是因不在派生表而被丢弃。
- **无人机槽与 AI 槽**：
  - `drones`（及 AI 槽的 `automation`/`aiAssist`）接入真实消费点：无人机辅助提升太空/地表采矿量与采矿效率；`automation` 减少功耗或提升研究/分析产出（具体数值随试玩调优，必须有行为测试覆盖）。
  - AI 槽解锁考古面板的**批量分析**（一键连续分析所有未分析文物），`automation` 提升其效率/研究收益。
- **其余无消费点的模块属性**：扫描模块经别名映射出的 `scanResolution`、模块授予的 `anomalySense`、`excavation`、`xenobiology` 全部接上具体效果（如 `anomalySense` 扩大异常探测范围并提高异常事件收益；`excavation` 缩短挖掘/采集时间并提升地表采集收益；`xenobiology` 在扫描有生命行星时提供额外经验与档案信息，直到阶段 5 扩展生物系统）。
- **同批修复的小问题**：
  - `SpaceState._mine` 与 `SurfaceState._extract` 冷却用 `1/60` 硬编码递减，改为按帧时间 `dt` 递减，并让 `miningRate` 影响冷却。
  - `weaponRange` 生效：超出射程的目标不能被命中，HUD 提示“超出射程”，不再让弹丸飞出 40,000 单位。

### 1.2 技能 `bonuses` 消费（已完成）

| 加成键 | 生效位置 |
| --- | --- |
| `scanSpeed` | 与 `scanAssist` 合并计算扫描时长（`1.6 / factor`） |
| `xp` | 乘入 `GameState.addXp` 经验获取 |
| `fuelSaving` | 降低 `ShipSystem.jumpFuelCost`（设下限保证耗油为正） |
| `salvage` | 乘算 `CombatSystem.salvageWreck` 打捞数量 |
| `evidenceChance` | 文物分析未完全成功时，按概率仍产出一条假设（hypothesis）线索 |
| `anomalyResearch` | 提高扫描异常/异常事件的科研点收益 |
| `diplomacy` | 乘算对话和任务带来的正声望增量 |
| `xenobiology` | 扫描有生命行星给额外经验/档案奖励（直到生物系统上线） |
| `aiAssist` | 与 `automation` 一起作用于分析成功率与科研点收益 |

### 1.3 让 11 个无效科技产生效果（已完成）

> 额外接通了剩余两个科技 capability（`trade`、`xenobiology`），并修复技能 `overdrive` 原先误查科技 capability 的问题。`precisionDating` 改为实际提升 15% 分析成功率与遗迹精确年龄带，移除了无人监听的 `archaeology:capability` 事件。`matterRelay` 抵达时以船体承伤弥补燃料缺口（保留最低 1 点船体）。

每个 capability 给一个贴合 `desc` 的最小可测效果（标 `*` 的两个在实现时确认玩法方向）：

| 科技 / capability | 最小效果建议 |
| --- | --- |
| `energy_cell` / `burstFire` | 爆发射击：一次扳机连射 3 发，轮间冷却略增（若手感差则改为直接加武器伤害） |
| `q_entangle` / `quantumScanning` | 扫描无视常规距离衰减/距离 ×3，且完成更快 |
| `q_collapse` / `probabilityWeapons` | 武器有 25% 概率造成 2 倍暴击（战斗事件带 `crit` 标记） |
| `q_chrono` / `precisionDating` | 扫描遗迹直接给出精确年代区间，分析成功率 +15%（同时处理 `onTechResearched` 里没人监听的 `archaeology:capability` 事件：接监听或删除） |
| `q_teleport` / `matterRelay` * | 燃料不足时的紧急跳跃：不足部分以船体损伤为代价 |
| `spatial_curvature` / `gravityModelling` | `jumpEfficiency` +25%，安全着陆距离阈值放宽 50% |
| `spatial_farsight` / `farsight` | 星图新增“高亮含已知遗迹/异常星系”开关（不做“查看未访问星系详情”，因为星图现在已经显示了未访问星系的行星数和生命数） |
| `civ_diplomacy` / `diplomacy` | 正声望收益额外 ×1.3 |
| `civ_culture` / `culturalInsight` | 对话选项显示结果预告（声望/合同/能力门槛提示） |
| `civ_xenotech` / `xenotechIntegration` | 古代/外星模块功耗降低 20% |
| `civ_espionage` / `espionage` * | 轻量版：在文明面板对比已知文明的实时行情比价 |

### 1.4 跳跃蓄力 `chargeTime`（已完成）

当前 `MapState.jump` 在同一帧里调 `ftl.jump()` 紧接着 `ftl.arrive()`。改为三段式：`beginJump`（校验并扣燃料、进入蓄力）→ 星图进度条 → 蓄力满后 `arrive` 并切回太空。蓄力中禁止重复跳跃；按 `Esc` 关闭星图取消跳跃并退还燃料。蓄力是瞬时状态，不写入存档。

**阶段 1 验收**
- 阶段 0 的白名单测试在**没有任何遗留豁免清单**的情况下通过：57 个模块上的全部 stats 键、全部技能 `bonuses`、55 个科技 capability 全部被消费。
- 行为对比测试：安装 `drone_t1`/`ai_t2` 前后，采矿、扫描、伤害或研究指标按预期变化；`recharge` 测试证明 `hullRegen` 能回复船体。
- 每个新 capability 至少 1 个模拟层测试；蓄力跳跃测试覆盖“蓄力中不能二次跳跃”“取消退燃料”“蓄力中存档无污染”。

---

## 阶段 2 — 战斗与风险闭环 + 已宣称功能收尾（已完成）

1. **残骸可见、提示打捞**：`CombatSystem.wrecks` 目前只存在于数据和存档中，玩家只能在 140 单位内按 `E` 盲捡。在 `SpaceState` 为每个残骸生成可见模型（残骸块 + 发光信标），随 `wreck:spawned` / `wreck:salvaged` 增删；进入范围时 HUD 显示资源、数量和距离提示；切换星系清理旧模型。
2. **按危险度刷遭遇**：在 `SpaceState` 加遭遇计时器，由 `system.danger`（目前是死字段）、区域危险和声望驱动，不再只靠事件选项刷怪。`zealot` 需要与 Vherrathi 敌对关系；`ancient` 只在未知区域/遗迹密集区出现。跳跃后有安全宽限期，空间站周边为安全区；保留 2400 距离脱战规则。
3. **战斗可读性**：在 `Objects.js` 为 4 类敌机分别建模（替换八面体）；HUD 目标档案显示敌舰血条/护盾条；敌舰开火有可见弹道/曳光，不再凭空掉血。
4. **星图书签与筛选**：书签写进 `Galaxy.serialize()`（`bookmarks` 数组）随存档保留；已标记星系画可见标记；重开星图时把 `scene.filter` 回写到筛选按钮高亮样式（修复当前筛选生效但按钮不高亮的不一致）。
5. **存档 JSON 导出/导入 UI**：把已有的 `SaveSystem.exportJSON` / `importJSON` 接到暂停菜单和主菜单存档界面，导入失败显示 `GameState.lastLoadError`。
6. **补本地化漏口**：`ArchaeologySystem.hypotheses()` 改为 i18n key 并补齐中英文案；`CATEGORY_LABELS` 改走 `i18n.t('archive.cat.*')`；扩展 `test_i18n.mjs` 覆盖这两处。

**阶段 2 验收**：击杀后太空里可见残骸并能通过提示打捞；受控时钟测试下高 danger 星系遭遇频率高于低 danger 星系；书签随存档保留；中文界面下假说与档案分类无英文硬编码。

---

## 阶段 3 — 文明政治与经济产生真实后果

1. **声望影响价格与服务**：`ResourceSystem.price` 随声望浮动，卖价比例不再固定 0.8；敌对声望（`< -0.4`）拒绝交易与维修，并返回本地化的 `reasonKey` 提示。
2. **政治状态驱动玩法**：战争期间交战方领地价格与遭遇率上升，停火后恢复；结盟解锁贸易折扣或专属商品；迁移实际改变一小批星系的 `civId` 并把变更存入存档（不再只改 `migrationTarget` 字符串）。
3. **清理假库存 `stock`**：买入时扣减 `stock` 且库存不足不能买，或者干脆移除库存列。推荐扣减库存。
4. **可重复合同（建议本阶段做）**：目前 14 个任务全是一次性的，中后期缺经济目标。给空间站加 2–3 个可重复小合同（运送、打捞、普查），也让 `salvage` 技能有长期用武之地。

**阶段 3 验收**：价格随声望变化；战争在测试中改变价格与遭遇率；迁移改变 `civId` 且读档保持；库存行为一致。

---

## 阶段 4 — 主线结局

1. **触发条件**：`mysteryStage() === m5` 且完成 `q_theQuestion`（或把 `q_theQuestion` 最后一个目标明确写成在核心回应终局）。
2. **三种结局取向**（正式撰写中英文案，入 `data/i18n`）：回应网络 / 静默切断 / 向四个活文明公开一切。
3. **不打断自由探索**：结局画面展示玩家**自己**确认出的时间线（读取 `eventRecords()`，未确认的事件仍显示为假说/未知）与本次远征统计，配后日谈文案。“继续探索”回到游戏。`flags.endingChoice` 与 `flags.endingRewardClaimed` 持久化，读档不会重复弹窗或重复领奖；给一个小纪念奖励（档案徽章、涂装色或外观）。

**阶段 4 验收**：playthrough 测试把状态推到 m5 并完成终局任务 → 弹出结局 → 选择一次 → 读档验证不重复弹窗/发奖；未达 m5 永不触发。

---

## 阶段 5 — 地表深度与平台体验（后续扩展）

- **地表交互**：岩石/遗迹加圆柱近似碰撞；挖掘改为受 `excavation` 影响的短读条（移动可打断）；`planet.life` 星球生成简单生物/生态点，扫描写入 `species` 档案，让 `xenobiology` 成为核心构筑；地表暴露伤害要么改扣独立“宇航服能量”，要么把提示文案改为明确由飞船护盾/生命维持承压（当前文案暗示是宇航服受损，实际扣的是船盾/船体）。
- **自定义按键补全**：Settings 已有重绑定界面，但 `SurfaceState` 硬编码 `E/F/V/M`，`SpaceState` 硬编码 `E`（打捞）与 `Tab`。统一改走 `game.binding()` 并补进 `DEFAULT_BINDINGS`。
- **手柄与无障碍**：`Input` 增加 Gamepad 轮询（飞行 + UI 确认/关闭）；提供对色盲友好的战斗/筛选配色。
- **音频**：把“稀疏五度持续音”占位音乐替换为随太空/遗迹/战斗变化的分层合成氛围垫，或少量本地音乐音轨。

---

## 执行纪律

- 模拟规则只写在无 DOM 的 `src/sim`，UI 只渲染与调用。
- 新增 JSON 字段未被消费时测试直接失败（阶段 0 护栏）。
- 行为变更与 README 操作/功能表更新放在同一提交。
- 按内聚功能切小提交（如“太空残骸可视化”与“危险度遭遇生成”分开提交），验证通过后再推送。
