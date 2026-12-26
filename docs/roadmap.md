# Galaxy Explorer — Development Roadmap

> Companion to `design.md` and `architecture.md`. Chinese version:
> `docs/roadmap.zh-CN.md`.
>
> The vertical slice is playable end to end (flight -> scan -> jump -> land ->
> excavate -> analyse -> research/trade -> save/load), but a code audit found that
> breadth outran depth: several module stats, skill bonuses and technology
> capabilities are computed and displayed yet never consumed by gameplay, two of
> the fourteen quests cannot be unlocked, and the main mystery has no ending.
> This plan sequences the work so that promises made to the player are honoured
> before new breadth is added.

## Principles

1. **Pay off existing promises first.** Stats, modules, quests and UI features that
   already ship must do what they say before new systems are added.
2. **No time estimates; dependency order instead.** Work proceeds in phases
   0 -> 5. Each phase is independently playable, tested and committed.
3. **Small commits, green gates.** Each phase is split into small, separately
   revertable commits. Every phase ends with `npm test`, `npm run check` and
   `npm run test:browser` passing on a real browser.
4. **Layering stays intact.** Gameplay rules live in `src/sim` with no DOM access
   so Node tests can drive them; UI calls the simulation and renders the result.
5. **Tests for every new mechanic.** Simulation tests + content/i18n validation +
   jsdom UI tests when buttons/panels change + browser smoke coverage when
   rendering or pointer behaviour changes.

---

## Phase 0 — Tooling foundation, quest reachability, anti-dead-data guards (completed)

| Item | What changes | Acceptance |
| --- | --- | --- |
| Cross-platform `npm run check` | Replace the POSIX `for $(find ...)` loop with `scripts/check.mjs` (Node `fs` walk + `node --check`), so Windows and CI run the same check | `npm run check` passes locally on Windows and on Ubuntu CI |
| Wire the two orphan quests | `q_derelict` and `q_ashenSalvage` have no unlock source (`newGame`, dialogue/event `effects.quest`, or `rewards.unlockQuest`). Give them real entry points via existing quest rewards or existing dialogue options | Both quests appear in the missions panel and can be accepted and completed |
| Static content guards | Extend `tests/test_content.mjs`: (a) every quest has an unlock source and is reachable by BFS from the initial unlocked quests; (b) every module stat key is recognised by `ShipSystem.recompute` and consumed by gameplay | Injecting a dummy orphan quest or dead stat key into test fixtures fails the test |
| Docs & README alignment | Sync counts in README (en/zh), `design.md` and `architecture.md` with the data packs (57 modules, 14 quests, 28 artifacts, 15 events, 123 tests) | Documented numbers match `data/*.json` and `npm test` |

---

## Phase 1 — Make numbers real: modules, skills, techs and jump charge (completed)

### 1.1 Module stats and derived-stat consumption (completed)

> `chargeTime` is now consumed by §1.4 jump charge; the Phase 0 module-stat
> consumption pending list is empty. Batch analysis unlocks when AI
> `automation > 1` (above the starter Basic Ship Intelligence).

- **Hull regeneration**: `Game._tick` stops hand-rolling shield regen and calls
  `state.shipSystem.recharge(dt)` instead. `ShipSystem.recharge` already existed
  but was never called, leaving armour `regen` -> `hullRegen` and the `repair`
  skill bonus inert. Shield regen behaviour stays unchanged.
- **Module `*Assist` stats**: `miningAssist`, `scanAssist`, `combatAssist`,
  `researchAssist`, `translationAssist` and `archAssist` are multipliers on
  their parent stat (module data uses values like `1` for baseline and `1.4` for
  tier 1). `ShipSystem.recompute` must multiply them into `miningYield`, scan
  speed, weapon damage/rate, `research`, `translation` and `analysis` instead of
  dropping unknown keys.
- **Drone and AI slots**:
  - `drones` (and `automation`/`aiAssist` from the AI slot) get real consumers:
    drone assist improves mining yield/rate in space and on foot, and `automation`
    reduces module power draw or boosts research/analysis (final tuning decided
    alongside playtest, always covered by behavioural tests).
  - AI slot also unlocks **batch artefact analysis** in the archaeology panel
    (analyse every unanalysed artefact in one action), with `automation` improving
    throughput or research yield.
- **Remaining module stats with no consumer**: `scanResolution` (scanner
  `resolution`), `anomalySense`, `excavation` and `xenobiology` where granted by
  modules are wired to concrete effects (e.g. `anomalySense` widens the anomaly
  detection/radar range and boosts anomaly event rewards; `excavation` reduces
  excavation/extraction time and improves surface node yield; `xenobiology`
  grants bonus XP and archive detail when scanning living worlds until Phase 5
  expands biology).
- **Small correctness fixes in the same pass**:
  - `SpaceState._mine` and `SurfaceState._extract` decrement their cooldown by
    frame time (`dt`), not a hard-coded `1/60`. `miningRate` feeds the cooldown.
  - `weaponRange` gates firing: targets beyond weapon range cannot be hit and the
    HUD reports out-of-range rather than letting bolts fly 40,000 units.

### 1.2 Skill `bonuses` consumption (completed)

| Bonus key | Where it takes effect |
| --- | --- |
| `scanSpeed` | Combined with `scanAssist` in scan duration (`1.6 / factor`) |
| `xp` | Multiplies `GameState.addXp` gains |
| `fuelSaving` | Reduces `ShipSystem.jumpFuelCost` (floored so cost stays positive) |
| `salvage` | Multiplies `CombatSystem.salvageWreck` quantity |
| `evidenceChance` | Failed artefact analysis still has a chance to yield a hypothesis |
| `anomalyResearch` | Boosts research gained from scanning anomalies / anomaly events |
| `diplomacy` | Multiplies positive reputation gains from dialogue and quests |
| `xenobiology` | Extra XP / archive reward for scanning life-bearing planets (until biology) |
| `aiAssist` | Feeds analysis chance and research gain together with `automation` |

### 1.3 The 11 inert technology capabilities (completed)

> Also wired the remaining two tech capabilities (`trade`, `xenobiology`) and
> fixed `overdrive` to read skill capabilities. `precisionDating` removed the
> unheard `archaeology:capability` emit after moving its +15% analysis chance
> and precise ruin age bands into live consumers. `matterRelay` applies hull
> damage with a 1-point survival floor on arrival.

Each capability gets a minimal, testable effect faithful to its `desc` (two
marked `*` are design choices to confirm during implementation):

| Tech / capability | Proposed minimal effect |
| --- | --- |
| `energy_cell` / `burstFire` | Burst fire: one trigger pull fires a short 3-shot volley with slightly longer between-burst recovery (or +damage if volley UI feels poor) |
| `q_entangle` / `quantumScanning` | Scans ignore the normal range penalty / range x3 and complete faster |
| `q_collapse` / `probabilityWeapons` | 25% chance of a 2x critical hit on weapon damage (`crit` flag on combat event) |
| `q_chrono` / `precisionDating` | Scanning a ruin reveals its precise age band; analysis success +15% (also wire or remove the unheard `archaeology:capability` event in `onTechResearched`) |
| `q_teleport` / `matterRelay` * | Emergency jump when fuel is short: pay the fuel deficit in hull damage |
| `spatial_curvature` / `gravityModelling` | `jumpEfficiency` +25% and landing distance threshold widened by 50% |
| `spatial_farsight` / `farsight` | Galactic map filter/highlight toggle for systems with known ruins or anomalies (not "view unvisited details", which the map already shows) |
| `civ_diplomacy` / `diplomacy` | Additional x1.3 multiplier on positive reputation gains |
| `civ_culture` / `culturalInsight` | Dialogue options show outcome hints (reputation / quest / capability hints) |
| `civ_xenotech` / `xenotechIntegration` | Ancient / alien modules draw 20% less power |
| `civ_espionage` / `espionage` * | Lightweight version: compare live market prices across discovered civilisations in the civ panel |

### 1.4 Jump charge (`chargeTime`) (completed)

`MapState.jump` currently calls `ftl.jump()` and `ftl.arrive()` in the same frame.
Split into `beginJump` (validate, spend fuel, start charging) -> progress bar on
the map -> `arrive` when `chargeTime` elapses and switch to space. Re-entrant
jumps are blocked while charging; closing the map (`Esc`) cancels the jump and
refunds fuel. Charging is transient and never serialised into saves.

**Phase 1 acceptance**
- The Phase 0 whitelist test passes with **zero** pending lists: all module
  stat keys on the 57 modules, all skill `bonuses` keys and all 55 tech
  capabilities are consumed.
- Behavioural comparison tests install `drone_t1` / `ai_t2` and assert changes in
  mining, scanning, damage or research; `recharge` test proves `hullRegen`
  restores hull.
- Every new capability has at least one simulation test; charge-jump tests cover
  "no double jump", "cancel refunds fuel" and "save during charge is clean".

---

## Phase 2 — Combat & risk loop, shipped-feature wrap-up (completed)

1. **Visible, salvageable wrecks.** `CombatSystem.wrecks` currently only exists in
   data — players press `E` blind within 140 units. Render each wreck in
   `SpaceState` (debris mesh + glowing beacon), keep it in sync on
   `wreck:spawned` / `wreck:salvaged`, show a HUD prompt with resource, quantity
   and distance when in range, and clean up on system change.
2. **Danger-driven hostile encounters.** Spawn encounters in `SpaceState` on a
   timer driven by `system.danger` (currently a dead field), region hazard and
   reputation, instead of only via event choices. `zealot` requires hostile
   Vherrathi standing; `ancient` only in unknown regions / dense ruins. Grant a
   post-jump grace period and a safety bubble near stations; keep the existing
   2400-unit disengage rule.
3. **Combat readability.** Distinct models per hostile archetype in `Objects.js`
   (replace octahedrons), target HP/shield bar in the HUD dossier, visible enemy
   projectiles or tracer effects instead of invisible damage ticks.
4. **Bookmarks and map filters.** Persist bookmarks in `Galaxy.serialize()`
   (`bookmarks` array), draw a visible marker on bookmarked systems, and restore
   filter button highlight classes from `scene.filter` when reopening the map.
5. **Save JSON export / import UI.** Wire existing `SaveSystem.exportJSON` /
   `importJSON` into pause and main-menu save screens, surfacing
   `GameState.lastLoadError` on failure.
6. **i18n gaps.** Convert `ArchaeologySystem.hypotheses()` strings to i18n keys
   with en/zh content, move `CATEGORY_LABELS` to `i18n.t('archive.cat.*')`, and
   extend `test_i18n.mjs` to cover both paths.

**Phase 2 acceptance:** wrecks are visible after kills and salvaged via prompt;
high-danger systems produce more encounters in controlled-clock tests; bookmarks
survive save/load; no English-only hypothesis or category strings under `zh`.

---

## Phase 3 — Civilisation politics and economy with real consequences

1. **Reputation affects prices and services.** `ResourceSystem.price` scales with
   reputation; sell ratio moves with standing instead of a flat 0.8. Hostile
   standing (`< -0.4`) refuses trade and repair with localised `reasonKey` text.
2. **Politics drives mechanics.** War raises local prices and encounter rates in
   involved territories until ceasefire; alliances unlock trade discounts or
   exclusive goods; migration actually changes system `civId` for a small set of
   systems and serialises the change (rather than only setting `migrationTarget`).
3. **Remove fake market stock.** Either deduct `stock` on purchase and block buys
   above stock, or drop the misleading stock column. Deducting stock is preferred.
4. **Repeatable contracts (recommended in this phase).** All 14 quests are
   one-off; add 2–3 station repeatable contracts (haul, salvage, survey) to give
   mid/late-game economy goals and make the `salvage` skill pay off.

**Phase 3 acceptance:** prices change with reputation; war changes prices and
encounter rate in tests; migration changes `civId` and survives save/load; stock
behaves consistently.

---

## Phase 4 — Main story finale

1. **Trigger**: `mysteryStage() === m5` and `q_theQuestion` completed (or make the
   last objective of `q_theQuestion` explicitly the final answer at the core).
2. **Three endings** (authored in en and zh in data/i18n): respond to the
   network / silence it / publish everything to the four living civilisations.
3. **Does not end the sandbox.** Ending modal shows the timeline the player
   actually confirmed (`eventRecords()`, unresolved events stay marked as
   hypotheses/unknown), run stats and an epilogue. "Continue exploring" returns to
   play. `flags.endingChoice` and `flags.endingRewardClaimed` persist so loading
   never re-triggers or re-pays the finale. Give a small permanent memento
   (archive badge, hull tint or cosmetic).

**Phase 4 acceptance:** playthrough test drives state to m5 + finale quest, sees
the ending, chooses once, reloads, and verifies no duplicate popup or reward;
unreached m5 never triggers the finale.

---

## Phase 5 — Surface depth and platform polish (post-loop)

- **Surface interaction**: simple cylinder collision for rocks/ruins; excavation
  becomes a short progress-bar action scaled by `excavation` (cancellable);
  `planet.life` worlds spawn simple fauna/ecology sites scanned into `species`
  archive entries (making `xenobiology` a build-defining skill); environmental
  exposure either drains a suit meter or updates its text to say it strains ship
  shields/life support (today it damages ship shield/hull while flavour implies
  the suit).
- **Rebinding completeness**: Settings already has a rebind UI, but `SurfaceState`
  hardcodes `E/F/V/M` and `SpaceState` hardcodes `E` (salvage) and `Tab`. Route
  them through `game.binding()` and add them to `DEFAULT_BINDINGS`.
- **Gamepad & accessibility**: Gamepad polling in `Input` (flight + UI confirm);
  colourblind-friendly combat/filter palettes.
- **Audio**: replace the placeholder sparse-fifth drone music with layered
  synth pads reacting to space / ruins / combat, or small local audio tracks.

---

## Execution discipline

- Simulation rules stay in `src/sim` (DOM-free); UI renders and calls methods.
- New JSON fields fail tests unless consumed (Phase 0 guard).
- Update README controls/feature tables in the same commit as behaviour changes.
- Commit per coherent feature (e.g. "Show wrecks in space" separate from
  "Spawn encounters from system danger"), push once verified.
