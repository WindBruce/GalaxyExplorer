/**
 * Quest system: data-driven templates instantiated with concrete targets
 * resolved against the live galaxy, so objectives always point at real
 * systems, planets, ruins and civilisations.
 */
export class QuestSystem {
  constructor(state) {
    this.state = state;
    /** @type {Array<object>} */
    this.active = [];
    /** @type {Array<object>} */
    this.completed = [];
    this.failed = [];
    /** Quest ids the player has unlocked (available to start). */
    this.unlocked = [];
    /** Quest ids that already paid their signing bonus. */
    this.accepted = new Set();
    this._wireEvents();
  }

  get templates() {
    return this.state.data.quests.quests;
  }

  template(id) {
    return this.templates.find((q) => q.id === id) ?? null;
  }

  /** Quests that can be started right now. */
  available() {
    const out = [];
    for (const tpl of this.templates) {
      if (this.isActive(tpl.id) || this.completed.some((q) => q.id === tpl.id)) continue;
      if (!this.unlocked.includes(tpl.id)) continue;
      out.push(tpl);
    }
    return out;
  }

  /** Unlock a quest for the player (does not start it). */
  unlock(questId) {
    if (this.unlocked.includes(questId)) return false;
    this.unlocked.push(questId);
    const tpl = this.template(questId);
    if (tpl) {
      this.state.bus.emit('quest:available', { id: questId, title: tpl.title });
      this.state.archive.add('event', `quest_${questId}`, {
        name: `Contract: ${tpl.title}`,
        summary: tpl.description,
        meta: { giver: tpl.giver, category: tpl.category },
      });
    }
    return true;
  }

  isActive(id) {
    return this.active.some((q) => q.id === id);
  }

  get(id) {
    return this.active.find((q) => q.id === id) ?? this.completed.find((q) => q.id === id) ?? null;
  }

  /** Start a quest, resolving 'any' targets against the galaxy. */
  start(questId) {
    const tpl = this.template(questId);
    if (!tpl) return { ok: false, reason: 'Unknown quest', reasonKey: 'sim.unknownQuest' };
    if (this.isActive(questId)) return { ok: false, reason: 'Already active', reasonKey: 'sim.questActive' };
    if (this.completed.some((q) => q.id === questId)) {
      return { ok: false, reason: 'Already completed', reasonKey: 'sim.questComplete' };
    }

    const resolution = { targetGroups: {} };
    const objectives = tpl.objectives.map((o, i) => this._resolveObjective(questId, o, i, resolution));
    if (this._hasUnresolvedRequiredTarget(objectives)) {
      return {
        ok: false,
        reason: 'No valid target for this quest in the current galaxy',
        reasonKey: 'sim.questNoTarget',
      };
    }

    const quest = {
      id: tpl.id,
      title: tpl.title,
      giver: tpl.giver,
      category: tpl.category,
      chain: tpl.chain,
      description: tpl.description,
      objectives,
      startedAt: this.state.clock.stardate,
      rewards: tpl.rewards,
      state: 'active',
    };
    this.active.push(quest);
    this.state.bus.emit('quest:started', { id: questId, title: tpl.title, objectives });
    // Already there: a travel objective whose target is the current system is done.
    for (const o of objectives) {
      if (o.type === 'travelTo' && o.targetId === this.state.location.systemId) this._advance(quest, o);
    }
    // The signing bonus is paid once per contract: taking a quest, dropping
    // it and taking it again used to farm experience, levels and credits.
    if (!this.accepted.has(questId)) {
      this.accepted.add(questId);
      this.state.addXp(50);
    }
    return { ok: true, quest };
  }

  /** Refuse to start a quest when a required dynamic target could not be resolved. */
  _hasUnresolvedRequiredTarget(objectives) {
    return objectives.some((objective) => {
      if (objective.type === 'travelTo' && objective.target === 'any') return !objective.targetId;
      if (objective.type === 'scanBody' && ['anyRuin', 'anyDerelict'].includes(objective.target)) {
        return !objective.targetId;
      }
      if (objective.type === 'landOnPlanet' && objective.target === 'anyRuinPlanet') {
        return !objective.targetId || !objective.systemId;
      }
      return false;
    });
  }

  /** Resolve an objective template into a concrete, trackable objective. */
  _resolveObjective(questId, o, index, resolution = { targetGroups: {} }) {
    const galaxy = this.state.galaxy;
    const obj = { ...o, index, progress: 0, required: o.count ?? 1, done: false, targetId: null, targetName: null };
    const targetGroup = o.targetGroup
      ? (resolution.targetGroups[o.targetGroup] ??= {})
      : null;

    switch (o.type) {
      case 'travelTo': {
        const qualifies = (s) => {
          if (o.region && s.regionId !== o.region) return false;
          if (o.hasRuin && !s.ruins.length) return false;
          if (o.hasLandableRuin && !s.ruins.some((ruin) => this._landablePlanetForRuin(s, ruin))) return false;
          return true;
        };
        // The nearest candidate, so a contract is not handed out for a system
        // the player cannot reach yet: picking from the first systems in
        // generation order sent the prologue's targets to the galactic core.
        const fromId = this.state.location.systemId;
        const nearest = (systems) => systems.reduce((best, s) => (
          !best || galaxy.distanceLy(fromId, s.id) < galaxy.distanceLy(fromId, best.id) ? s : best
        ), null);
        // `preferHome` is for the prologue's first archaeology contract: its
        // ruin is the starter ruin the player already has at home.
        const home = o.preferHome && galaxy.home && qualifies(galaxy.home) ? galaxy.home : null;
        const pick = home ?? nearest(galaxy.allSystems().filter((s) => !s.visited && qualifies(s)));
        if (pick) {
          obj.targetId = pick.id;
          obj.targetName = pick.name;
          obj.region = o.region ?? pick.regionId;
          if (targetGroup) {
            targetGroup.system = pick;
            targetGroup.requiresLandableRuin = Boolean(o.hasLandableRuin);
          }
        }
        break;
      }
      case 'scanBody': {
        if (o.target === 'anyRuin') {
          let system = targetGroup?.system ?? null;
          let ruin = targetGroup?.ruin ?? null;
          if (!system && !targetGroup) system = galaxy.findSystems((s) => s.ruins.length > 0 && !s.visited)[0] ?? null;
          if (system && !ruin) {
            ruin = targetGroup?.requiresLandableRuin
              ? system.ruins.find((site) => this._landablePlanetForRuin(system, site)) ?? null
              : system.ruins[0] ?? null;
          }
          if (system && ruin) {
            obj.targetId = ruin.id;
            obj.targetName = ruin.name;
            obj.systemId = system.id;
            obj.ruinId = ruin.id;
            if (targetGroup) {
              targetGroup.system = system;
              targetGroup.ruin = ruin;
              targetGroup.planet = this._landablePlanetForRuin(system, ruin);
            }
          }
        } else if (o.target === 'anyDerelict') {
          const st = galaxy.findSystems((s) => s.stations.some((x) => x.derelict)).flatMap((s) => s.stations.filter((x) => x.derelict))[0];
          if (st) { obj.targetId = st.id; obj.targetName = st.name; }
        }
        break;
      }
      case 'landOnPlanet': {
        let system = targetGroup?.system ?? null;
        let ruin = targetGroup?.ruin ?? null;
        if (!system && !targetGroup) {
          system = galaxy.findSystems((s) => s.ruins.some((site) => this._landablePlanetForRuin(s, site)))[0] ?? null;
        }
        if (system && (!ruin || !this._landablePlanetForRuin(system, ruin))) {
          ruin = system.ruins.find((site) => this._landablePlanetForRuin(system, site)) ?? null;
        }
        const planet = this._landablePlanetForRuin(system, ruin);
        if (system && ruin && planet) {
          obj.targetId = planet.id;
          obj.targetName = planet.name;
          obj.systemId = system.id;
          obj.ruinId = ruin.id;
          if (targetGroup) {
            targetGroup.system = system;
            targetGroup.ruin = ruin;
            targetGroup.planet = planet;
          }
        }
        break;
      }
      case 'collectResource':
        obj.targetId = o.resource;
        obj.targetName = this.state.data.resources[o.resource]?.name ?? o.resource;
        obj.required = o.count ?? 1;
        break;
      case 'analyzeArtifact':
        obj.artifactType = o.artifactType ?? null;
        break;
      case 'reachReputation':
        obj.targetId = o.civ;
        obj.targetName = this.state.civs.get(o.civ)?.name ?? o.civ;
        break;
      case 'researchTech':
        obj.targetId = o.target;
        obj.targetName = this.state.tech.nameOf(o.target);
        break;
      case 'returnTo':
      case 'talkTo':
        obj.targetId = o.civ;
        obj.targetName = this.state.civs.get(o.civ)?.name ?? o.civ;
        break;
      case 'scanSystem':
        obj.region = o.region ?? null;
        break;
      default:
        break;
    }
    return obj;
  }

  /** Resolve the actual landable planet associated with a ruin. */
  _landablePlanetForRuin(system, ruin) {
    if (!system || !ruin) return null;
    const direct = system.planets.find((planet) => planet.id === ruin.planetId && planet.landable);
    if (direct) return direct;
    return system.planets.find((planet) => planet.landable && planet.ruinSiteIds.includes(ruin.id)) ?? null;
  }

  /** Progress an objective. Returns true if it (newly) completed. */
  _advance(quest, obj, amount = 1) {
    if (obj.done) return false;
    obj.progress = Math.min(obj.required, obj.progress + amount);
    if (obj.progress >= obj.required) {
      obj.done = true;
      this.state.bus.emit('quest:objective', { questId: quest.id, title: quest.title, objective: obj.desc ?? obj.type });
      return true;
    }
    return false;
  }

  _wireEvents() {
    const bus = this.state.bus;

    bus.on('travel:complete', ({ systemId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'travelTo' && !o.done && (!o.targetId || o.targetId === systemId)) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('scan:system', ({ systemId, regionId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'scanSystem' && !o.done && (!o.region || o.region === regionId)) this._advance(q, o);
          if (o.type === 'travelTo' && o.targetId === systemId) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('scan:body', ({ bodyId, kind, systemId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'scanBody' && !o.done) {
            const targetMatches = !o.targetId || o.targetId === bodyId;
            const systemMatches = !o.systemId || !systemId || o.systemId === systemId;
            if (targetMatches && systemMatches) this._advance(q, o);
          }
          if (o.type === 'scanAnomaly' && kind === 'anomaly') this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('resource:gained', ({ id, qty }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'collectResource' && !o.done && o.targetId === id) this._advance(q, o, qty);
        }
      }
      this._checkCompletion();
    });

    bus.on('artifact:analyzed', ({ type, artifactId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'analyzeArtifact' && !o.done && (!o.artifactType || o.artifactType === type)) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('ruin:discovered', () => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'discoverRuin' && !o.done) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('landing', ({ planetId, systemId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type !== 'landOnPlanet' || o.done) continue;
          const targetMatches = !o.targetId || o.targetId === planetId;
          const systemMatches = !o.systemId || !systemId || o.systemId === systemId;
          if (targetMatches && systemMatches) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('hostile:destroyed', () => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'defeatHostiles' && !o.done) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('tech:researched', ({ id }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'researchTech' && !o.done && o.targetId === id) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('civ:discovered', ({ id }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if (o.type === 'discoverCiv' && !o.done && o.targetId === id) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });

    bus.on('dialogue:end', ({ civId }) => {
      for (const q of this.active) {
        for (const o of q.objectives) {
          if ((o.type === 'returnTo' || o.type === 'talkTo') && !o.done && o.targetId === civId) this._advance(q, o);
        }
      }
      this._checkCompletion();
    });
  }

  _checkCompletion() {
    for (const q of [...this.active]) {
      if (q.objectives.every((o) => o.done)) {
        this.complete(q.id);
      }
    }
  }

  complete(id) {
    const idx = this.active.findIndex((q) => q.id === id);
    if (idx < 0) return { ok: false };
    const quest = this.active.splice(idx, 1)[0];
    quest.state = 'completed';
    quest.completedAt = this.state.clock.stardate;
    this.completed.push(quest);

    const r = quest.rewards ?? {};
    if (r.credits) this.state.player.credits += r.credits;
    if (r.research) this.state.research.points += r.research;
    if (r.xp) this.state.addXp(r.xp);
    if (r.resources) {
      for (const [res, qty] of Object.entries(r.resources)) this.state.resources.add(res, qty);
    }
    if (r.reputation && quest.giver && quest.giver !== 'unknown') {
      this.state.civs.adjustReputation(quest.giver, r.reputation / 100);
      this.state.civs.get(quest.giver)?.questsCompleted.push(quest.id);
    }
    if (r.unlockQuest) this.unlock(r.unlockQuest);

    this.state.bus.emit('quest:completed', { id: quest.id, title: quest.title, rewards: r });
    this.state.archive.add('event', `quest_done_${quest.id}`, {
      name: `Completed: ${quest.title}`,
      summary: quest.description,
      meta: { giver: quest.giver, rewards: r },
    });
    return { ok: true, quest, rewards: r };
  }

  abandon(id) {
    const idx = this.active.findIndex((q) => q.id === id);
    if (idx < 0) return false;
    const [quest] = this.active.splice(idx, 1);
    quest.state = 'abandoned';
    this.failed.push(quest);
    this.state.bus.emit('quest:abandoned', { id, title: quest.title });
    return true;
  }

  /** Objectives display helper. */
  describe(quest) {
    return quest.objectives.map((o) => ({
      text: o.desc ?? o.type,
      done: o.done,
      progress: o.required > 1 ? `${o.progress}/${o.required}` : null,
      target: o.targetName,
    }));
  }

  /** Drop every quest - active, completed or failed - and every unlock. */
  reset() {
    this.active = [];
    this.completed = [];
    this.failed = [];
    this.unlocked = [];
    this.accepted = new Set();
  }

  serialize() {
    return {
      active: this.active,
      completed: this.completed.map((q) => q.id),
      unlocked: this.unlocked,
      accepted: [...this.accepted],
    };
  }

  deserialize(data) {
    if (!data) return;
    this.active = data.active ?? [];
    this.completed = (data.completed ?? []).map((id) => ({ id, title: this.template(id)?.title ?? id, rewards: {} }));
    this.unlocked = data.unlocked ?? [];
    this.accepted = new Set(data.accepted ?? []);
  }
}
