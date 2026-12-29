/* ------------------------------------------------------------------ */
/* Create/update payload rewriting for module flags & video subjects  */
/* ------------------------------------------------------------------ */

export const MODULE_ID = "multiple-rings";
export const FLAG_PATH = `flags.${MODULE_ID}.ringAppearance`;
export const SUBJECT_VIDEO_FLAG_PATH = `flags.${MODULE_ID}.subjectVideo`;
export const TOKEN_FLAG_PATH = `token.${FLAG_PATH}`;
export const TOKEN_SUBJECT_VIDEO_FLAG_PATH = `token.${SUBJECT_VIDEO_FLAG_PATH}`;

// Default AE priority of an "override" change (CONST mode 5 × 10).
export const DEFAULT_OVERRIDE_PRIORITY = 50;

const PHASE_RANK = Object.freeze({ initial: 0, aura: 1, final: 2 });

/** Ring values are pack ids; anything else (null, migrated non-strings) is coerced. */
export function normalizeRingValue(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

const OPERATOR_IDENTIFIER = "__$OPERATOR$__";

function serializedOperatorType(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (!Object.prototype.hasOwnProperty.call(v, OPERATOR_IDENTIFIER)) return null;
  const op = v[OPERATOR_IDENTIFIER];
  return (op === "ForcedDeletion" || op === "ForcedReplacement") ? op : null;
}

export function isDataFieldOperator(v) {
  if (!v || typeof v !== "object") return false;
  if (serializedOperatorType(v)) return true;
  const ops = globalThis.foundry?.data?.operators;
  if (!ops) return false;
  if (typeof ops.DataFieldOperator === "function" && v instanceof ops.DataFieldOperator) return true;
  if (typeof ops.ForcedDeletion === "function" && v instanceof ops.ForcedDeletion) return true;
  if (typeof ops.ForcedReplacement === "function" && v instanceof ops.ForcedReplacement) return true;
  return false;
}

export function isForcedDeletion(v) {
  if (serializedOperatorType(v) === "ForcedDeletion") return true;
  const FD = globalThis.foundry?.data?.operators?.ForcedDeletion;
  return Boolean(typeof FD === "function" && v instanceof FD);
}

export function isForcedReplacement(v) {
  if (serializedOperatorType(v) === "ForcedReplacement") return true;
  const FR = globalThis.foundry?.data?.operators?.ForcedReplacement;
  return Boolean(typeof FR === "function" && v instanceof FR);
}

/** Changes array of an ActiveEffect (Foundry v14: system.changes). */
export function effectChanges(effect) {
  const changes = effect?.system?.changes;
  return Array.isArray(changes) ? changes : [];
}

/** Whether an ActiveEffect currently applies (not disabled nor suppressed). */
export function effectIsActive(effect) {
  return Boolean(effect?.active);
}

/** Fast check whether an Actor or raw ActorDelta source carries any effect matching `pred`. */
export function containerHasMatchingEffect(container, pred) {
  if (!container) return false;
  if (container.effects) {
    for (const e of container.effects) {
      if (pred(e)) return true;
    }
  }
  if (container.items) {
    for (const item of container.items) {
      if (!item?.effects) continue;
      for (const e of item.effects) {
        if (pred(e)) return true;
      }
    }
  }
  return false;
}

function effectTouchesRingOrVideo(effect) {
  return effectChanges(effect).some(c => {
    const k = c?.key;
    return k === FLAG_PATH || k === TOKEN_FLAG_PATH
      || k === SUBJECT_VIDEO_FLAG_PATH || k === TOKEN_SUBJECT_VIDEO_FLAG_PATH;
  });
}

function deltaHasStateOverrides(deltaSrc) {
  if (!deltaSrc || typeof deltaSrc !== "object") return false;
  for (const [k, v] of Object.entries(deltaSrc)) {
    if (k === "_id" || k === "effects" || k === "items") continue;
    if (v === null || v === undefined) continue;
    if (typeof v === "object") {
      if (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** Original live TokenDocument behind an open TokenConfig preview clone, or null. */
export function previewOrigDoc(tokenOrDoc) {
  if (!tokenOrDoc) return null;
  if (tokenOrDoc._previewType === "config") return tokenOrDoc._original?.document ?? null;
  const obj = tokenOrDoc._object;
  if (obj?._previewType === "config") return obj._original?.document ?? null;
  return null;
}

/** Actor behind a token/prototype document (or the actor itself), avoiding lazy ActorDelta materialization on unlinked tokens. */
export function actorOf(doc) {
  if (!doc) return null;
  if (doc.documentName === "Actor") return doc;
  if (doc.documentName === "Token" && !doc.actorLink) {
    // After deleteActor, Foundry leaves an orphaned syntheticActor on already-materialized
    // unlinked tokens even though baseActor is null and reload will drop it.
    if (doc.baseActor === null && !(doc.actorId && game.actors?.get(doc.actorId))) return null;
    if (doc.isLazyDelta) {
      const deltaSrc = doc._source?.delta;
      const hasDeltaFx = (deltaSrc?.effects?.length > 0) || (deltaSrc?.items?.length > 0);
      if (!hasDeltaFx) {
        const base = doc.baseActor ?? (doc.actorId ? game.actors?.get(doc.actorId) : null) ?? null;
        // Keep the delta lazy unless it overrides actor state AND baseActor carries
        // a ring/video effect whose condition/suppression could depend on that state.
        if (!deltaHasStateOverrides(deltaSrc) || !containerHasMatchingEffect(base, effectTouchesRingOrVideo)) {
          return base;
        }
      }
      // During Game#initializeDocuments(), Foundry guards lazy deltas with
      // _preventActorDeltaAccess so doc.actor returns null. Do not fall back to
      // the unmodified baseActor when the delta has overrides that may alter effects.
      const preventAccess = Boolean(
        doc.constructor?._preventActorDeltaAccess
        ?? globalThis.foundry?.documents?.TokenDocument?._preventActorDeltaAccess
      );
      if (preventAccess) return null;
    }
  }
  return doc.actor
    ?? (doc.parent?.documentName === "Actor" ? doc.parent : null)
    ?? (doc.actorId ? game.actors?.get(doc.actorId) : null)
    ?? null;
}

/**
 * Resolve an ActiveEffect override for any change matching `keyMatch(key)`,
 * mirroring Foundry v14's phase + priority ordering (higher phase, then higher
 * priority wins; later effects win ties). Only `"override"` changes apply.
 * @returns {string|undefined} normalized value ("" = explicit reset), or undefined when no active effect matches.
 */
export function resolveEffectOverride(actor, keyMatch) {
  try {
    if (!actor) return undefined;
    const fx = actor.appliedEffects ?? actor.effects;
    if (!fx) return undefined;
    const changeTypes = globalThis.foundry?.documents?.ActiveEffect?.CHANGE_TYPES
      ?? globalThis.CONST?.ACTIVE_EFFECT_CHANGE_TYPES;
    const configChangeTypes = globalThis.CONFIG?.ActiveEffect?.changeTypes;
    let rollData;
    let rollDataLoaded = false;
    let out;
    let bestPhase = -Infinity;
    let bestPriority = -Infinity;
    for (const effect of fx) {
      if (!effectIsActive(effect)) continue;
      let conditionData;
      let conditionDataLoaded = false;
      for (const change of effectChanges(effect)) {
        if (!keyMatch(change?.key)) continue;
        // Respect change.type (Foundry v14): only "override" replaces string ring/video flags.
        const cType = change.type;
        if (cType !== undefined && cType !== null && cType !== "" && cType !== "override") continue;
        // Respect system per-change conditions (e.g. dnd5e 6.x FiltersField on changes[].conditions).
        if (typeof change.conditions?.check === "function"
          && !configChangeTypes?.[cType || "override"]?.skipConditions) {
          try {
            if (!rollDataLoaded) {
              rollDataLoaded = true;
              rollData = typeof actor.getRollData === "function" ? (actor.getRollData() ?? {}) : {};
            }
            if (!conditionDataLoaded) {
              conditionDataLoaded = true;
              conditionData = typeof effect.getReplacementData === "function"
                ? (effect.getReplacementData(rollData) ?? rollData)
                : rollData;
            }
            if (change.conditions.check(conditionData) === false) continue;
          } catch { /* ignore faulty system condition evaluators */ }
        }
        let phaseKey = typeof change.phase === "string" ? change.phase : "initial";
        // Match DAE v14's effectivePhase promotion for unstamped "initial" changes
        // (unless DAE's `disableEffects` setting is enabled, in which case DAE skips promotion).
        if (phaseKey === "initial" && !effect?.flags?.dae?.phaseStamped) {
          let daeDisabled = false;
          try { daeDisabled = Boolean(globalThis.game?.settings?.get?.("dae", "disableEffects")); } catch { /* noop */ }
          const daePhase = daeDisabled
            ? undefined
            : globalThis.DAE?.ValidSpec?.actorSpecs?.union?.allSpecsObj?.[change.key]?.phase;
          if (typeof daePhase === "string" && Object.prototype.hasOwnProperty.call(PHASE_RANK, daePhase)) {
            phaseKey = daePhase;
          }
        }
        const phaseRank = Object.prototype.hasOwnProperty.call(PHASE_RANK, phaseKey) ? PHASE_RANK[phaseKey] : 0;
        const typeDefault = changeTypes?.[cType || "override"]?.defaultPriority;
        const fallbackPriority = Number.isFinite(typeDefault) ? typeDefault : DEFAULT_OVERRIDE_PRIORITY;
        const raw = change.priority;
        let priority = (raw === null || raw === undefined || raw === "") ? fallbackPriority : Number(raw);
        if (!Number.isFinite(priority)) priority = fallbackPriority;
        if (phaseRank > bestPhase || (phaseRank === bestPhase && priority >= bestPriority)) {
          bestPhase = phaseRank;
          bestPriority = priority;
          out = normalizeRingValue(change.value);
        }
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

export function hasStoredModuleFlag(doc, flagKey) {
  if (!doc) return false;
  const src = doc._source ?? doc;
  const mod = src?.flags?.[MODULE_ID];
  return !!mod && typeof mod === "object" && Object.prototype.hasOwnProperty.call(mod, flagKey);
}

export function diffTouchesModuleFlag(flagsDiff, flagKey) {
  if (!flagsDiff) return false;
  if (isForcedDeletion(flagsDiff) || isForcedReplacement(flagsDiff)) return true;
  if (typeof flagsDiff !== "object") return false;
  if (`-=${MODULE_ID}` in flagsDiff || `==${MODULE_ID}` in flagsDiff) return true;
  if (!(MODULE_ID in flagsDiff)) return false;
  const mod = flagsDiff[MODULE_ID];
  if (mod === null || isForcedDeletion(mod) || isForcedReplacement(mod)) return true;
  if (!mod || typeof mod !== "object") return false;
  return Object.keys(mod).some(k => k.replace(/^(-=|==)/, "") === flagKey);
}

export function hasVideoExtension(path) {
  if (!path || typeof path !== "string") return false;
  const trimmed = path.trim();
  if (!trimmed) return false;
  const clean = trimmed.split(/[?#]/)[0].toLowerCase();
  const ext = clean.includes(".") ? clean.slice(clean.lastIndexOf(".") + 1) : "";
  const exts = globalThis.CONST?.VIDEO_FILE_EXTENSIONS;
  if (exts && typeof exts === "object") return Object.prototype.hasOwnProperty.call(exts, ext);
  return ext === "webm" || ext === "mp4" || ext === "m4v" || ext === "ogv";
}

export function unwrapOperatorValue(v) {
  if (!isForcedReplacement(v)) return v;
  if (serializedOperatorType(v) === "ForcedReplacement") return v.value;
  const DataFieldOperator = globalThis.foundry?.data?.operators?.DataFieldOperator;
  return typeof DataFieldOperator?.get === "function" ? DataFieldOperator.get(v) : v?.value;
}

function isNonProxyForcedReplacement(v) {
  if (!isForcedReplacement(v) || serializedOperatorType(v) !== null) return false;
  const opSym = globalThis.foundry?.data?.operators?.OPERATOR_VALUE;
  if (typeof opSym === "symbol") {
    return Object.prototype.hasOwnProperty.call(v, opSym);
  }
  return Object.prototype.hasOwnProperty.call(v, "value");
}

/**
 * True when an operator is a plain object (not a ForcedReplacement Proxy):
 * Foundry's Pass-1 `setProperty` attaches trailing dotted keys onto it as
 * expandos that `SchemaField.reconstructOperator` / `_cleanType` discards.
 */
function absorbsTrailingExpandos(v) {
  return isForcedDeletion(v)
    || serializedOperatorType(v) !== null
    || isNonProxyForcedReplacement(v);
}

function isPlainObjectStrict(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) return true;
  // Support plain objects constructed in another realm (e.g. Node vm sandboxes)
  return Object.getPrototypeOf(proto) === null && proto.constructor?.name === "Object";
}

/**
 * Convert a non-plain DataModel instance (e.g. TokenDocument, Actor, Scene)
 * into a fresh plain object via `toObject()`. Plain objects with an own
 * `toObject` property are NOT converted, matching Foundry's `DataModel.cleanData`.
 */
function materializeDataModel(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || isDataFieldOperator(v)) return null;
  if (isPlainObjectStrict(v)) return null;
  if (typeof v.toObject !== "function") return null;
  try {
    const plain = v.toObject();
    return isPlainObjectStrict(plain) ? plain : null;
  } catch {
    return null;
  }
}

function hasCastableMethod(v, allowToJSON = false) {
  if (!v || typeof v !== "object" || Array.isArray(v) || isDataFieldOperator(v)) return false;
  return typeof v.toObject === "function" || (allowToJSON && typeof v.toJSON === "function");
}

/**
 * Mirror Foundry v14 `DataModelSchemaField._cast` (`toObject()`) and
 * `ObjectField._cast` (`toObject()` / `toJSON()`), materializing custom
 * wrappers without mutating them. Returns `null` when `v` has no cast method or
 * when `toObject()`/`toJSON()` throws (preserving Foundry's own error).
 */
function materializeCastableObject(v, { allowToJSON = false, fallbackEmpty = false } = {}) {
  if (!hasCastableMethod(v, allowToJSON)) return null;
  try {
    const out = typeof v.toObject === "function" ? v.toObject() : v.toJSON();
    if (isPlainObjectStrict(out)) return out;
    return fallbackEmpty ? {} : null;
  } catch {
    return null;
  }
}

const SKIPPED_PROPS = new Set(["__proto__", "constructor", "prototype"]);

function isFoundryDataModel(v) {
  const DM = globalThis.foundry?.abstract?.DataModel;
  return typeof DM === "function" && v instanceof DM;
}

function cloneIntermediateForProbe(val) {
  if (Array.isArray(val)) return val.slice();
  if (isForcedReplacement(val) && !absorbsTrailingExpandos(val)) {
    const inner = unwrapOperatorValue(val);
    if (Array.isArray(inner)) return rewrapForcedReplacement(val, inner.slice());
    if (inner && typeof inner === "object" && isPlainObjectStrict(inner)) {
      return rewrapForcedReplacement(val, Object.assign(Object.create(Object.getPrototypeOf(inner)), inner));
    }
    return null;
  }
  if (val && typeof val === "object" && !isDataFieldOperator(val) && isPlainObjectStrict(val)) {
    return Object.assign(Object.create(Object.getPrototypeOf(val)), val);
  }
  return null;
}

/** Non-mutating dotted property setter mirroring Foundry's `setProperty` (incl. Array/Proxy & SKIPPED_PROPERTIES). */
function setPropertyClonedPath(target, pathStr, val) {
  const parts = pathStr.split(".");
  for (const p of parts) {
    if (SKIPPED_PROPS.has(p)) return false;
  }
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    const next = cur[p];
    if (next === undefined) {
      cur[p] = {};
    } else {
      const cloned = cloneIntermediateForProbe(next);
      if (!cloned) return false;
      cur[p] = cloned;
    }
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = val;
  return true;
}

/**
 * Simulate Foundry v14's exact Pass-1 `expandObjectInPlace` -> `_cast` order
 * on a `toObject()` / `toJSON()` wrapper without mutating the caller's object:
 *  - `Foundry DataModel` & `Date` read internal state rather than expandos,
 *    so cast directly without touching `val`.
 *  - Other wrappers (plain objects or custom classes returning `{ ...this }`)
 *    are probed on a non-mutating clone with trailing flat `key.*` applied.
 */
function evaluateCastableWithTrailingFlat(obj, key, val, {
  allowToJSON = false,
  fallbackEmpty = false,
  applyLaterFlat = true
} = {}) {
  if (!hasCastableMethod(val, allowToJSON)) return null;
  let subject = val;
  let usedProbe = false;
  let castMethodOverwritten = false;
  if (applyLaterFlat && !(val instanceof Date) && !isFoundryDataModel(val)
    && isPlainPayloadObj(obj) && Object.prototype.hasOwnProperty.call(obj, key)) {
    const keys = Object.keys(obj);
    const idx = keys.indexOf(key);
    const prefix = `${key}.`;
    const hasTrailing = idx >= 0 && keys.some((k, i) => i > idx && k.startsWith(prefix));
    if (hasTrailing) {
      const probe = Object.assign(Object.create(Object.getPrototypeOf(val)), val);
      for (let i = idx + 1; i < keys.length; i++) {
        const k = keys[i];
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        try { setPropertyClonedPath(probe, rest, obj[k]); } catch { /* noop */ }
      }
      castMethodOverwritten = !hasCastableMethod(probe, allowToJSON);
      subject = probe;
      usedProbe = true;
    }
  }
  if (castMethodOverwritten) return fallbackEmpty ? {} : null;
  let mat = materializeCastableObject(subject, { allowToJSON, fallbackEmpty });
  // If probing a custom class instance failed (e.g. private #fields), fall back to direct cast.
  if (!mat && usedProbe) {
    mat = materializeCastableObject(val, { allowToJSON, fallbackEmpty });
  }
  if (!mat) return null;
  if (typeof val.toObject === "function" && mat.toObject === val.toObject) delete mat.toObject;
  if (allowToJSON && typeof val.toJSON === "function" && mat.toJSON === val.toJSON) delete mat.toJSON;
  return mat;
}

/** Remove flat `key.*` keys appearing after `key` on `obj` (mirroring Pass-1 expandos discarded by `_cast`). */
function discardLaterFlat(obj, key) {
  if (!isPlainPayloadObj(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return;
  const keys = Object.keys(obj);
  const idx = keys.indexOf(key);
  if (idx < 0) return;
  const prefix = `${key}.`;
  for (let i = idx + 1; i < keys.length; i++) {
    if (keys[i].startsWith(prefix)) delete obj[keys[i]];
  }
}

function rewrapForcedReplacement(orig, val) {
  if (serializedOperatorType(orig) === "ForcedReplacement") {
    return { ...orig, value: val };
  }
  const FR = globalThis.foundry?.data?.operators?.ForcedReplacement;
  if (typeof FR === "function") {
    return isNonProxyForcedReplacement(orig) ? new FR(val) : FR.create(val);
  }
  return val;
}

function isPlainPayloadObj(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || isDataFieldOperator(v)) return false;
  return isPlainObjectStrict(v);
}

function isKeyShadowedByBranchAncestor(obj, keys, keyIdx, ancestorPrefixes) {
  for (let j = 0; j < ancestorPrefixes.length; j++) {
    const ancKey = ancestorPrefixes[j];
    const ancIdx = keys.indexOf(ancKey);
    if (ancIdx < 0) continue;
    if (ancIdx > keyIdx) return true;
    const ancVal = obj[ancKey];
    if (ancIdx < keyIdx && absorbsTrailingExpandos(ancVal)) {
      if (!isKeyShadowedByBranchAncestor(obj, keys, ancIdx, ancestorPrefixes.slice(0, j))) {
        return true;
      }
    }
  }
  return false;
}

function isPathShadowedOn(obj, topKey, fullParts) {
  if (!topKey) return false;
  const keys = Object.keys(obj);
  const idx = keys.indexOf(topKey);
  if (idx < 0) return false;
  const topParts = topKey.split(".");
  const topVal = obj[topKey];
  const topAbsorbsTrailingExpandos = absorbsTrailingExpandos(topVal);
  let branchPrefix = "";
  const ancestorPrefixes = [];
  for (let i = 0; i < fullParts.length; i++) {
    if (i >= topParts.length && topAbsorbsTrailingExpandos) break;
    const baseSeg = fullParts[i].replace(/^(-=|==)/, "");
    const topIsOpHere = i < topParts.length && (topParts[i].startsWith("-=") || topParts[i].startsWith("=="));
    const curSeg = i < topParts.length ? topParts[i] : baseSeg;
    const curBranchPrefix = i === 0 ? curSeg : `${branchPrefix}.${curSeg}`;
    // A plain key on the same segment never overwrites a legacy `==`/`-=` operator
    // (SchemaField.#cleanKeys applies operators regardless of key order); only a later
    // plain ancestor above the operator shadows it during expandObjectInPlace.
    // Conversely, an earlier non-overwritten ForcedDeletion or non-Proxy operator
    // ancestor absorbs trailing dotted keys as expandos that Foundry discards.
    const ancIdx = curBranchPrefix !== topKey ? keys.indexOf(curBranchPrefix) : -1;
    if (i < fullParts.length - 1 && ancIdx >= 0) {
      if (!topIsOpHere && ancIdx > idx) return true;
      const ancVal = obj[curBranchPrefix];
      if (ancIdx < idx && absorbsTrailingExpandos(ancVal)
        && !isKeyShadowedByBranchAncestor(obj, keys, ancIdx, ancestorPrefixes)) {
        return true;
      }
    }
    const topOp = topIsOpHere ? topParts[i].slice(0, 2) : null;
    const firstSlotForOp = (op) => {
      const opKey = i === 0 ? `${op}${baseSeg}` : `${branchPrefix}.${op}${baseSeg}`;
      const opDotPrefix = `${opKey}.`;
      for (let kIdx = 0; kIdx < keys.length; kIdx++) {
        const k = keys[kIdx];
        if (k !== opKey && !(op === "==" && k.startsWith(opDotPrefix))) continue;
        if (isKeyShadowedByBranchAncestor(obj, keys, kIdx, ancestorPrefixes)) continue;
        return kIdx;
      }
      return -1;
    };
    const topOpFirstSlot = topIsOpHere ? firstSlotForOp(topOp) : -1;
    for (const op of ["-=", "=="]) {
      const opKey = i === 0 ? `${op}${baseSeg}` : `${branchPrefix}.${op}${baseSeg}`;
      const otherFirstSlot = firstSlotForOp(op);
      if (otherFirstSlot < 0) continue;
      if (!topIsOpHere) return true;
      if (op !== topOp) {
        // In expandObjectInPlace, `==seg` and `-=seg` occupy their first-seen slot in `copy`;
        // SchemaField.#cleanKeys runs them in slot order so the later slot wins.
        if (otherFirstSlot > topOpFirstSlot) return true;
        continue;
      }
      // Same operator (`==seg` vs `==seg.*`): an exact `==seg` after `topKey` overwrites it.
      for (let kIdx = idx + 1; kIdx < keys.length; kIdx++) {
        if (keys[kIdx] === opKey && !isKeyShadowedByBranchAncestor(obj, keys, kIdx, ancestorPrefixes)) {
          return true;
        }
      }
    }
    ancestorPrefixes.push(curBranchPrefix);
    branchPrefix = curBranchPrefix;
  }
  return false;
}

function shadowsEarlierSiblingOn(container, key) {
  const keys = Object.keys(container);
  const idx = keys.indexOf(key);
  if (idx <= 0) return false;
  const firstSeg = key.split(".")[0];
  for (let i = 0; i < idx; i++) {
    const prev = keys[i];
    if (prev === key) continue;
    if (prev === firstSeg || prev.startsWith(`${firstSeg}.`) || key.startsWith(`${prev}.`)) return true;
    if (!key.includes(".") && prev.startsWith(`${key}.`)) return true;
  }
  return false;
}

/**
 * Apply Foundry's exact Pass-1 `expandObjectInPlace` merge for flat `key.*`
 * entries appearing AFTER an existing plain object (or ForcedReplacement Proxy)
 * at `obj[key]`.
 */
function mergeLaterFlatInto(obj, key, { unwrapReplacement = false, cloneCastableChild = false } = {}) {
  if (!isPlainPayloadObj(obj) || !Object.prototype.hasOwnProperty.call(obj, key)) return false;
  const raw = obj[key];
  // Non-Proxy operators (`new ForcedReplacement(v)` or serialized `{ __$OPERATOR$__ }`)
  // do not forward Pass-1 `setProperty` mutations into their inner value.
  if (absorbsTrailingExpandos(raw)) return false;
  const target = unwrapReplacement ? unwrapOperatorValue(raw) : raw;
  if (!isPlainPayloadObj(target)) return false;
  const keys = Object.keys(obj);
  const idx = keys.indexOf(key);
  if (idx < 0) return false;
  const prefix = `${key}.`;
  const clonedChildren = cloneCastableChild ? new Set() : null;
  let merged = false;
  for (let i = idx + 1; i < keys.length; i++) {
    const k = keys[i];
    if (!k.startsWith(prefix)) continue;
    const rest = k.slice(prefix.length);
    if (!rest) continue;
    if (cloneCastableChild) {
      const dot = rest.indexOf(".");
      if (dot > 0) {
        const seg0 = rest.slice(0, dot);
        const subRest = rest.slice(dot + 1);
        const child = target[seg0];
        if (hasCastableMethod(child, true)) {
          if (child instanceof Date || isFoundryDataModel(child)) {
            // Date / DataModel read internal state; Pass-1 expando is discarded by _cast.
            delete obj[k];
            merged = true;
            continue;
          }
          if (isPlainObjectStrict(child)) {
            if (!clonedChildren.has(seg0)) {
              target[seg0] = Object.assign(Object.create(Object.getPrototypeOf(child)), child);
              clonedChildren.add(seg0);
            }
            try {
              setPropertyClonedPath(target[seg0], subRest, obj[k]);
              delete obj[k];
              merged = true;
            } catch { /* leave un-assignable path */ }
          }
          // Non-plain class instances (which may hold #private fields or WeakMap state)
          // are never shallow-cloned here; leave trailing key untouched for safe cast/Foundry.
          continue;
        }
      }
    }
    try {
      foundry.utils.setProperty(target, rest, obj[k]);
      delete obj[k];
      merged = true;
    } catch {
      // Non-object intermediate on target: leave untouched for Foundry's own error.
    }
  }
  return merged;
}

/**
 * Normalize mixed flat/nested `flags` and `flags.multiple-rings` branches on
 * `obj` following Foundry's Pass-1 / Pass-2 `expandObjectInPlace` order so
 * reads, shadowing checks, and writes never diverge across passes.
 * Casts each `toObject()`/`toJSON()` node at most once (matching `ObjectField._cast`).
 * @returns {boolean} true if a castable wrapper threw and must be treated as blocked.
 */
function normalizeFlagsOn(obj, prefixSegs) {
  if (!isPlainPayloadObj(obj)) return false;
  const castDone = new Map();
  const markCast = (c, k) => {
    let s = castDone.get(c);
    if (!s) { s = new Set(); castDone.set(c, s); }
    s.add(k);
  };
  const wasCast = (c, k) => Boolean(castDone.get(c)?.has(k));
  let castFailed = false;

  const normalizeBranch = (container, key, cloneChild = false) => {
    const val = container[key];
    if (hasCastableMethod(val, true)) {
      const mat = evaluateCastableWithTrailingFlat(container, key, val, { allowToJSON: true, fallbackEmpty: true });
      markCast(container, key);
      if (mat) {
        container[key] = mat;
        discardLaterFlat(container, key);
      } else {
        castFailed = true;
      }
      return;
    }
    mergeLaterFlatInto(container, key, { cloneCastableChild: cloneChild });
  };
  const flagsKey = [...prefixSegs, "flags"].join(".");
  if (Object.prototype.hasOwnProperty.call(obj, flagsKey)
    && !isPathShadowedOn(obj, flagsKey, [...prefixSegs, "flags"])) {
    normalizeBranch(obj, flagsKey, true);
    const flagsObj = obj[flagsKey];
    if (isPlainPayloadObj(flagsObj) && Object.prototype.hasOwnProperty.call(flagsObj, MODULE_ID)
      && !isPathShadowedOn(flagsObj, MODULE_ID, [MODULE_ID])) {
      normalizeBranch(flagsObj, MODULE_ID);
    }
  }
  const modKey = `${flagsKey}.${MODULE_ID}`;
  if (Object.prototype.hasOwnProperty.call(obj, modKey)
    && !isPathShadowedOn(obj, modKey, [...prefixSegs, "flags", MODULE_ID])) {
    normalizeBranch(obj, modKey);
  }
  for (const m of findAllPayloadPaths(obj, [...prefixSegs, "flags"])) {
    if (!m.shadowed && !wasCast(m.container, m.key) && hasCastableMethod(m.value, true)) {
      const mat = evaluateCastableWithTrailingFlat(m.container, m.key, m.value, { allowToJSON: true, fallbackEmpty: true });
      markCast(m.container, m.key);
      if (mat) {
        m.container[m.key] = mat;
        discardLaterFlat(m.container, m.key);
      } else {
        castFailed = true;
      }
    }
  }
  for (const m of findAllPayloadPaths(obj, [...prefixSegs, "flags", MODULE_ID])) {
    if (!m.shadowed && !wasCast(m.container, m.key) && hasCastableMethod(m.value, true)) {
      const mat = evaluateCastableWithTrailingFlat(m.container, m.key, m.value, { allowToJSON: true, fallbackEmpty: true });
      markCast(m.container, m.key);
      if (mat) {
        m.container[m.key] = mat;
        discardLaterFlat(m.container, m.key);
      } else {
        castFailed = true;
      }
    }
  }
  return castFailed;
}

/**
 * Normalize mixed nested/flat `ring` and `ring.subject` branches on `obj`
 * following Foundry's Pass-1 / Pass-2 `expandObjectInPlace` order so
 * `findPayloadPath` sees `==subject` / `-=subject` inside `ring` against later
 * flat `ring.*` keys.
 */
function normalizeRingOn(obj, prefixSegs) {
  if (!isPlainPayloadObj(obj)) return;
  const mergeNestedSubject = (ringContainer) => {
    const ringObj = unwrapOperatorValue(ringContainer);
    if (!isPlainPayloadObj(ringObj)) return;
    if (Object.prototype.hasOwnProperty.call(ringObj, "==subject")
      && !isPathShadowedOn(ringObj, "==subject", ["==subject"])) {
      mergeLaterFlatInto(ringObj, "==subject", { unwrapReplacement: true });
    }
    if (Object.prototype.hasOwnProperty.call(ringObj, "subject")
      && !isPathShadowedOn(ringObj, "subject", ["subject"])) {
      mergeLaterFlatInto(ringObj, "subject", { unwrapReplacement: true });
    }
  };
  for (const seg of ["ring", "==ring"]) {
    const rKey = [...prefixSegs, seg].join(".");
    if (Object.prototype.hasOwnProperty.call(obj, rKey)
      && !isPathShadowedOn(obj, rKey, [...prefixSegs, seg])) {
      mergeLaterFlatInto(obj, rKey, { unwrapReplacement: true });
      mergeNestedSubject(obj[rKey]);
    }
    for (const sSeg of ["subject", "==subject"]) {
      const sKey = `${rKey}.${sSeg}`;
      if (Object.prototype.hasOwnProperty.call(obj, sKey)
        && !isPathShadowedOn(obj, sKey, [...prefixSegs, seg, sSeg])) {
        mergeLaterFlatInto(obj, sKey, { unwrapReplacement: true });
      }
    }
  }
}

/**
 * When `prefixSegs` targets a single top-level embedded field (e.g. `prototypeToken`),
 * resolve `==topKey`, `-=topKey`, `ForcedReplacement(topKey)`, `ForcedDeletion(topKey)`,
 * or a plain `obj[topKey]` (merging any later flat `topKey.*` entries into it
 * identically to Foundry's Pass-1 `expandObjectInPlace`).
 */
function resolveTopPrefixTarget(obj, prefixSegs, isCreate) {
  if (prefixSegs.length !== 1) return null;
  const topKey = prefixSegs[0];
  const eqKey = `==${topKey}`;
  const eqDotPrefix = `${eqKey}.`;
  const keys = Object.keys(obj);
  const eqIdx = keys.indexOf(eqKey);
  const firstEqIdx = keys.findIndex(k => k === eqKey || k.startsWith(eqDotPrefix));
  const delIdx = keys.indexOf(`-=${topKey}`);
  if (delIdx >= 0 && (firstEqIdx < 0 || delIdx > firstEqIdx)) return { stop: true };
  if (firstEqIdx >= 0) {
    if (eqIdx >= 0 && obj[eqKey] !== undefined) {
      const origEq = obj[eqKey];
      let inner = unwrapOperatorValue(origEq);
      if (hasCastableMethod(inner)) {
        const materialized = evaluateCastableWithTrailingFlat(obj, eqKey, inner, {
          fallbackEmpty: true,
          applyLaterFlat: !absorbsTrailingExpandos(origEq)
        });
        if (!materialized) return { stop: true };
        inner = materialized;
        obj[eqKey] = isForcedReplacement(origEq) ? rewrapForcedReplacement(origEq, inner) : inner;
        if (!absorbsTrailingExpandos(origEq)) discardLaterFlat(obj, eqKey);
        return { target: inner, isCreate: true };
      }
      if (!isPlainPayloadObj(inner)) return { stop: true };
      mergeLaterFlatInto(obj, eqKey, { unwrapReplacement: true, cloneCastableChild: true });
      return { target: inner, isCreate: true };
    }
    // Materialize dotted `==topKey.*` keys into `obj[eqKey]` matching Pass-1 expandObjectInPlace
    // (including when `obj[eqKey]` was explicitly `undefined`, which setProperty replaces with `{}`).
    const inner = {};
    let hasDotted = false;
    const startIdx = eqIdx >= 0 ? eqIdx + 1 : 0;
    for (let i = startIdx; i < keys.length; i++) {
      const k = keys[i];
      if (!k.startsWith(eqDotPrefix)) continue;
      const rest = k.slice(eqDotPrefix.length);
      if (!rest) continue;
      try {
        foundry.utils.setProperty(inner, rest, obj[k]);
        delete obj[k];
        hasDotted = true;
      } catch { /* leave un-assignable path for Foundry */ }
    }
    if (!hasDotted) return { stop: true };
    obj[eqKey] = inner;
    return { target: inner, isCreate: true };
  }
  if (!Object.prototype.hasOwnProperty.call(obj, topKey)) return null;
  const raw = obj[topKey];
  if (raw === undefined) return null;
  if (isForcedDeletion(raw)) return { stop: true };
  if (isForcedReplacement(raw)) {
    let inner = unwrapOperatorValue(raw);
    if (hasCastableMethod(inner)) {
      const materialized = evaluateCastableWithTrailingFlat(obj, topKey, inner, {
        fallbackEmpty: true,
        applyLaterFlat: !absorbsTrailingExpandos(raw)
      });
      if (!materialized) return { stop: true };
      inner = materialized;
      obj[topKey] = rewrapForcedReplacement(raw, inner);
      if (!absorbsTrailingExpandos(raw)) discardLaterFlat(obj, topKey);
      return { target: inner, isCreate: true };
    }
    if (!isPlainPayloadObj(inner)) return { stop: true };
    if (!absorbsTrailingExpandos(raw)) {
      mergeLaterFlatInto(obj, topKey, { unwrapReplacement: true, cloneCastableChild: true });
    }
    return { target: inner, isCreate: true };
  }
  if (hasCastableMethod(raw)) {
    const materializedRaw = evaluateCastableWithTrailingFlat(obj, topKey, raw, { fallbackEmpty: true });
    if (!materializedRaw) return { stop: true };
    obj[topKey] = materializedRaw;
    discardLaterFlat(obj, topKey);
    return { target: materializedRaw, isCreate };
  }
  if (isPlainPayloadObj(raw)) {
    mergeLaterFlatInto(obj, topKey, { cloneCastableChild: true });
    return { target: raw, isCreate };
  }
  return { stop: true };
}

/**
 * Collect every occurrence of a property path in Foundry's key-ordered
 * `expandObjectInPlace` evaluation order across flat, nested, and semi-flat
 * shapes. Never descends into DataFieldOperators unless `unwrapReplacement` is true.
 */
function findAllPayloadPaths(obj, segments, { unwrapReplacement = false } = {}) {
  const out = [];
  if (!isPlainPayloadObj(obj) || !segments.length) return out;
  for (const key of Object.keys(obj)) {
    const parts = key.split(".");
    if (parts.length > segments.length) continue;
    let match = true;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] !== segments[i] && !(unwrapReplacement && parts[i] === `==${segments[i]}`)) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    const localShadowed = isPathShadowedOn(obj, key, segments);
    if (parts.length === segments.length) {
      out.push({ container: obj, key, topKey: key, shadowed: localShadowed, value: obj[key] });
      continue;
    }
    const child = unwrapReplacement ? unwrapOperatorValue(obj[key]) : obj[key];
    for (const found of findAllPayloadPaths(child, segments.slice(parts.length), { unwrapReplacement })) {
      out.push({ ...found, topKey: key, shadowed: localShadowed || found.shadowed });
    }
  }
  return out;
}

/**
 * Locate the effective (last unshadowed) property path in a create/update
 * payload across flat, nested, and semi-flat shapes.
 */
export function findPayloadPath(obj, segments, opts = {}) {
  const active = findAllPayloadPaths(obj, segments, opts).filter(m => !m.shadowed);
  return active.length ? active[active.length - 1] : null;
}

function hasDottedReplacementAt(obj, segs) {
  if (!isPlainPayloadObj(obj) || !segs.length) return false;
  const opSegs = [...segs.slice(0, -1), `==${segs[segs.length - 1]}`];
  const opPrefix = `${opSegs.join(".")}.`;
  for (const key of Object.keys(obj)) {
    if (key.startsWith(opPrefix) && !isPathShadowedOn(obj, key, [...opSegs, "_"])) {
      return true;
    }
  }
  if (segs.length > 1) {
    for (const parent of findAllPayloadPaths(obj, segs.slice(0, -1))) {
      if (!parent.shadowed && hasDottedReplacementAt(parent.value, [segs[segs.length - 1]])) {
        return true;
      }
    }
  }
  return false;
}

function hasContainerOverride(obj, prefixSegs) {
  if (findPayloadPath(obj, [...prefixSegs, "-=flags"])
    || findPayloadPath(obj, [...prefixSegs, "==flags"])
    || findPayloadPath(obj, [...prefixSegs, "flags", `-=${MODULE_ID}`])
    || findPayloadPath(obj, [...prefixSegs, "flags", `==${MODULE_ID}`])
    || hasDottedReplacementAt(obj, [...prefixSegs, "flags"])
    || hasDottedReplacementAt(obj, [...prefixSegs, "flags", MODULE_ID])) {
    return true;
  }
  const flagsFound = findPayloadPath(obj, [...prefixSegs, "flags"]);
  if (flagsFound && flagsFound.value !== undefined
    && (!isPlainPayloadObj(flagsFound.value) || isDataFieldOperator(flagsFound.value))) {
    return true;
  }
  const modFound = findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID]);
  if (modFound && modFound.value !== undefined
    && (!isPlainPayloadObj(modFound.value) || isDataFieldOperator(modFound.value))) {
    return true;
  }
  return false;
}

export function hasPayloadModuleFlagControl(obj, prefixSegs, flagKey) {
  return Boolean(
    hasContainerOverride(obj, prefixSegs)
    || findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, flagKey])
    || findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, `-=${flagKey}`])
    || findPayloadPath(obj, [...prefixSegs, "flags", MODULE_ID, `==${flagKey}`])
  );
}

function writePayloadModuleFlag(obj, prefixSegs, flagKey, value, preferFlat) {
  if (normalizeFlagsOn(obj, prefixSegs)) return false;
  if (hasContainerOverride(obj, prefixSegs)) return false;

  // Remove ALL opposite (`-=key` vs `key`) and legacy `==key` replacement entries
  // across flat and nested branches so ObjectField.#reconstructOperators / mergeObject
  // never clobber our write.
  const baseKey = flagKey.startsWith("-=") ? flagKey.slice(2) : flagKey;
  const oppKey = flagKey.startsWith("-=") ? baseKey : `-=${baseKey}`;
  for (const dup of findAllPayloadPaths(obj, [...prefixSegs, "flags", MODULE_ID, oppKey])) {
    delete dup.container[dup.key];
  }
  for (const dup of findAllPayloadPaths(obj, [...prefixSegs, "flags", MODULE_ID, `==${baseKey}`])) {
    delete dup.container[dup.key];
  }

  // Update the winning (last unshadowed) match in-place and remove any earlier
  // or shadowed duplicates across flat/nested branches so no stale key survives.
  const fullParts = [...prefixSegs, "flags", MODULE_ID, flagKey];
  const existingAll = findAllPayloadPaths(obj, fullParts);
  const winner = existingAll.filter(m => !m.shadowed).at(-1) ?? null;
  for (const m of existingAll) {
    if (m !== winner) delete m.container[m.key];
  }
  if (winner) {
    winner.container[winner.key] = value;
    return true;
  }

  let target = obj;
  let relPrefix = prefixSegs;
  if (prefixSegs.length === 1) {
    const exactTopFlatFlags = `${prefixSegs[0]}.flags`;
    const topFlatFlagsPrefix = `${exactTopFlatFlags}.`;
    const topFlatAnyPrefix = `${prefixSegs[0]}.`;
    const keys = Object.keys(obj);
    const exactFlagsIdx = keys.indexOf(exactTopFlatFlags);
    const hasLaterTopFlatFlagsChildren = exactFlagsIdx >= 0
      && keys.some((k, i) => i > exactFlagsIdx && k.startsWith(topFlatFlagsPrefix));
    const hasAnyTopFlat = keys.some(k => k.startsWith(topFlatAnyPrefix));
    if (exactFlagsIdx >= 0 && !hasLaterTopFlatFlagsChildren && isPlainPayloadObj(obj[exactTopFlatFlags])
      && !isPathShadowedOn(obj, exactTopFlatFlags, fullParts)) {
      const flagsObj = obj[exactTopFlatFlags];
      const modFlatPrefix = `${MODULE_ID}.`;
      const hasFlatMod = Object.keys(flagsObj).some(k => k.startsWith(modFlatPrefix));
      if (hasFlatMod && !isPlainPayloadObj(flagsObj[MODULE_ID])) {
        flagsObj[`${MODULE_ID}.${flagKey}`] = value;
      } else {
        foundry.utils.setProperty(flagsObj, `${MODULE_ID}.${flagKey}`, value);
      }
      return true;
    }
    if (hasAnyTopFlat) {
      // Never create a nested `obj[prefixSegs[0]]` alongside flat `prefixSegs[0].*`
      // keys, because Foundry's expandObjectInPlace overwrites earlier flat keys.
      const flatKey = `${prefixSegs[0]}.flags.${MODULE_ID}.${flagKey}`;
      if (Object.prototype.hasOwnProperty.call(obj, flatKey)) delete obj[flatKey];
      obj[flatKey] = value;
      return true;
    }
    if (isPlainPayloadObj(obj[prefixSegs[0]])) {
      target = obj[prefixSegs[0]];
      relPrefix = [];
    }
  }

  const relPath = [...relPrefix, "flags", MODULE_ID, flagKey].join(".");
  const flatFlagsPrefix = [...relPrefix, "flags"].join(".") + ".";
  const targetKeys = Object.keys(target);
  const hasFlatFlags = targetKeys.some(k => k.startsWith(flatFlagsPrefix));
  const hasNestedFlags = !relPrefix.length && isPlainPayloadObj(target.flags);
  const nestedFlagsShadowed = hasNestedFlags && isPathShadowedOn(target, "flags", ["flags", MODULE_ID, flagKey]);

  if ((hasFlatFlags && !hasNestedFlags) || nestedFlagsShadowed) {
    // Never create a nested `flags` object alongside flat `flags.*` keys, and
    // append after any later flat `flags.*` key so expandObjectInPlace keeps it.
    if (Object.prototype.hasOwnProperty.call(target, relPath)) delete target[relPath];
    target[relPath] = value;
  } else if (hasNestedFlags) {
    const modFlatPrefix = `${MODULE_ID}.`;
    const hasFlatMod = Object.keys(target.flags).some(k => k.startsWith(modFlatPrefix));
    if (hasFlatMod && !isPlainPayloadObj(target.flags[MODULE_ID])) {
      target.flags[`${MODULE_ID}.${flagKey}`] = value;
    } else {
      foundry.utils.setProperty(target, relPath, value);
    }
  } else if (preferFlat) {
    target[relPath] = value;
  } else {
    foundry.utils.setProperty(target, relPath, value);
  }
  return true;
}

export function writeForcedDeletionFlag(obj, prefixSegs, flagKey, preferFlat) {
  const ForcedDeletion = globalThis.foundry?.data?.operators?.ForcedDeletion;
  if (typeof ForcedDeletion === "function") {
    writePayloadModuleFlag(obj, prefixSegs, flagKey, new ForcedDeletion(), preferFlat);
  } else {
    writePayloadModuleFlag(obj, prefixSegs, `-=${flagKey}`, null, preferFlat);
  }
}

function hasAnyFlagsInput(obj) {
  return Object.keys(obj).some(k =>
    k === "flags" || k === "==flags" || k === "-=flags" || k.startsWith("flags.")
  );
}

function cloneExistingFlags(doc) {
  const srcFlags = doc?._source?.flags;
  if (!srcFlags || typeof srcFlags !== "object") return {};
  if (typeof globalThis.foundry?.utils?.deepClone === "function") {
    return globalThis.foundry.utils.deepClone(srcFlags);
  }
  return structuredClone(srcFlags);
}

/**
 * Coerce a Scene `tokens` collection value into an Array of mutable plain token
 * objects, mirroring Foundry v14 `EmbeddedCollectionField._cast` / `ArrayField._cast`
 * (`Array`, `Map`/`Collection`, `Set`, integer-keyed plain object, or single
 * DataModel instance) without mutating live DataModel instances.
 */
function coerceSceneTokensArray(raw) {
  if (Array.isArray(raw)) {
    let changed = false;
    for (let i = 0; i < raw.length; i++) {
      if (materializeDataModel(raw[i])) { changed = true; break; }
    }
    if (!changed) return { arr: raw, changed: false };
    const copy = raw.map(el => materializeDataModel(el) ?? el);
    return { arr: copy, changed: true };
  }
  if (raw instanceof Map) {
    const arr = [];
    for (const [id, v] of raw.entries()) {
      const item = materializeDataModel(v) ?? v;
      if (item && typeof item === "object" && !("_id" in item)) item._id = id;
      arr.push(item);
    }
    return { arr, changed: true };
  }
  if (raw instanceof Set) {
    const arr = [];
    for (const v of raw) arr.push(materializeDataModel(v) ?? v);
    return { arr, changed: true };
  }
  if (isPlainPayloadObj(raw)) {
    const arr = [];
    let hasIntKey = false;
    for (const [k, v] of Object.entries(raw)) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0) {
        arr[i] = materializeDataModel(v) ?? v;
        hasIntKey = true;
      }
    }
    return hasIntKey ? { arr, changed: true } : { arr: null, changed: false };
  }
  const single = materializeDataModel(raw);
  if (single) return { arr: [single], changed: true };
  return { arr: null, changed: false };
}

/**
 * Apply flat `tokens.<idx>.*` / `==tokens.<idx>.*` keys onto an existing Array
 * (strict canonical array indices only — Foundry leaves non-canonical `"00"` as
 * ignored array expandos) or onto an intermediate plain object (which Foundry's
 * `ArrayField._cast` subsequently casts via `Number(k)`). Materializes any
 * `DataModel` values before mutating nested properties.
 */
function mergeFlatTokenKeysIntoArray(entry, target, keys, startIdx, flatPrefix, { wasArray, dataModelSlots = null }) {
  let merged = false;
  for (let i = startIdx; i < keys.length; i++) {
    const k = keys[i];
    if (!k.startsWith(flatPrefix)) continue;
    const rest = k.slice(flatPrefix.length);
    if (!rest) continue;
    const dot = rest.indexOf(".");
    const seg0 = dot < 0 ? rest : rest.slice(0, dot);
    const idx = Number(seg0);
    if (!Number.isInteger(idx) || idx < 0) continue;
    if (wasArray && String(idx) !== seg0) continue;
    const slotKey = wasArray ? idx : seg0;
    if (dot < 0) {
      const mat = materializeDataModel(entry[k]);
      target[slotKey] = mat ?? entry[k];
      if (dataModelSlots) {
        if (mat) dataModelSlots.add(slotKey);
        else dataModelSlots.delete(slotKey);
      }
      delete entry[k];
      merged = true;
      continue;
    }
    // Foundry's EmbeddedCollectionField._cleanElement -> DataModel.cleanData reads
    // `data._source`, discarding Pass-1 derived expandos on DataModel elements.
    if (dataModelSlots?.has(slotKey)) {
      delete entry[k];
      merged = true;
      continue;
    }
    const matExisting = materializeDataModel(target[slotKey]);
    if (matExisting) {
      target[slotKey] = matExisting;
      dataModelSlots?.add(slotKey);
      delete entry[k];
      merged = true;
      continue;
    }
    try {
      foundry.utils.setProperty(target, rest, entry[k]);
      delete entry[k];
      merged = true;
    } catch { /* leave un-assignable path for Foundry */ }
  }
  return merged;
}

/**
 * Resolve the effective `tokens` array and whether it is a full replacement
 * (`==tokens` / `ForcedReplacement`) from a Scene create/update payload,
 * honoring Foundry v14 `SchemaField.#cleanKeys` precedence, flat `tokens.*` /
 * `==tokens.*` expandos (including onto Array elements and non-canonical numeric
 * keys on plain objects), `Map`/`Set`/indexed-object casting, and non-mutating
 * `DataModel` `_source` preservation.
 */
export function extractSceneTokensUpdate(entry) {
  if (!isPlainPayloadObj(entry)) return { tokens: null, replaced: false };
  const keys = Object.keys(entry);
  const eqIdx = keys.indexOf("==tokens");
  const firstEqIdx = keys.findIndex(k => k === "==tokens" || k.startsWith("==tokens."));
  const delIdx = keys.indexOf("-=tokens");
  if (delIdx >= 0 && (firstEqIdx < 0 || delIdx > firstEqIdx)) return { tokens: null, replaced: true };

  let targetKey;
  let flatPrefix;
  let baseIdx;
  let replaced = false;
  if (firstEqIdx >= 0) {
    targetKey = "==tokens";
    flatPrefix = "==tokens.";
    baseIdx = eqIdx;
    replaced = true;
  } else {
    targetKey = "tokens";
    flatPrefix = "tokens.";
    baseIdx = keys.indexOf("tokens");
    if (baseIdx < 0 && !keys.some(k => k.startsWith(flatPrefix))) {
      return { tokens: null, replaced: false };
    }
  }

  if (baseIdx < 0) {
    const idxObj = {};
    const dmSlots = new Set();
    const merged = mergeFlatTokenKeysIntoArray(entry, idxObj, keys, 0, flatPrefix, { wasArray: false, dataModelSlots: dmSlots });
    if (!merged) return { tokens: null, replaced };
    const { arr } = coerceSceneTokensArray(idxObj);
    if (!arr) return { tokens: null, replaced };
    entry[targetKey] = arr;
    return { tokens: arr, replaced };
  }

  const origField = entry[targetKey];
  if (isForcedDeletion(origField)) return { tokens: null, replaced: true };
  if (!replaced) replaced = isForcedReplacement(origField);
  const raw = unwrapOperatorValue(origField);
  const wasArray = Array.isArray(raw);
  // Plain `tokens: undefined` is replaced with `{}` by Foundry's setProperty,
  // whereas `ForcedReplacement.create(undefined)` throws on Proxy set trap.
  const canExpandUndef = !isForcedReplacement(origField) && raw === undefined;
  const canMergeFlat = !absorbsTrailingExpandos(origField)
    && !(raw instanceof Map)
    && !(raw instanceof Set)
    && (wasArray || isPlainPayloadObj(raw) || canExpandUndef);
  const hasLaterFlat = canMergeFlat && keys.some((k, i) => i > baseIdx && k.startsWith(flatPrefix));

  let arr;
  let changed;
  if (!wasArray && (isPlainPayloadObj(raw) || canExpandUndef) && hasLaterFlat) {
    // Expand flat keys onto a plain object first so non-canonical keys (`"00"`, `""`, `" 0"`)
    // and `tokens: undefined` match Foundry's Pass-1 expandObjectInPlace -> ArrayField._cast(Number(k)).
    const idxObj = {};
    const dmSlots = new Set();
    if (raw) {
      for (const [k, v] of Object.entries(raw)) {
        const mat = materializeDataModel(v);
        if (mat) { idxObj[k] = mat; dmSlots.add(k); }
        else idxObj[k] = v;
      }
    }
    mergeFlatTokenKeysIntoArray(entry, idxObj, keys, baseIdx + 1, flatPrefix, { wasArray: false, dataModelSlots: dmSlots });
    const coerced = coerceSceneTokensArray(idxObj);
    arr = coerced.arr;
    changed = true;
  } else {
    const dmSlots = new Set();
    if (wasArray) {
      for (let i = 0; i < raw.length; i++) {
        if (materializeDataModel(raw[i])) dmSlots.add(i);
      }
    }
    const coerced = coerceSceneTokensArray(raw);
    arr = coerced.arr;
    changed = coerced.changed;
    if (wasArray && hasLaterFlat && arr) {
      if (mergeFlatTokenKeysIntoArray(entry, arr, keys, baseIdx + 1, flatPrefix, { wasArray: true, dataModelSlots: dmSlots })) {
        changed = true;
      }
    }
  }

  if (!arr) return { tokens: null, replaced };
  if (changed) {
    entry[targetKey] = isForcedReplacement(origField)
      ? rewrapForcedReplacement(origField, arr)
      : arr;
    // When coercing a Map, Set, or single DataModel into an Array, discard trailing
    // flat `tokens.*` keys (Foundry Pass-1 wrote them as expandos discarded by _cast).
    if (!wasArray && !isPlainPayloadObj(raw) && !canExpandUndef && !absorbsTrailingExpandos(origField)) {
      discardLaterFlat(entry, targetKey);
    }
  }
  return { tokens: arr, replaced };
}

/**
 * Intercept `ring.subject.texture` in Token/Actor/Scene create & update payloads
 * BEFORE core's DataModel validation runs:
 *  - Video path (.webm/.mp4/...) -> routed to `flags.multiple-rings.subjectVideo`
 *    and `ring.subject.texture` nulled so server IMAGE-only validation passes.
 *  - Static image or empty/null -> deletes `flags.multiple-rings.subjectVideo`
 *    ONLY when the target document actually had it stored.
 *  - `undefined` -> ignored (unset field in uncleaned payload).
 */
export function rewriteSubjectVideoInPayload(obj, { prefix = "", doc = null, isCreate = false, preserveExistingFlags = false } = {}) {
  if (!isPlainPayloadObj(obj)) return;
  const prefixSegs = prefix ? prefix.replace(/\.$/, "").split(".") : [];
  const topRes = resolveTopPrefixTarget(obj, prefixSegs, isCreate);
  if (topRes) {
    if (!topRes.stop) rewriteSubjectVideoInPayload(topRes.target, { prefix: "", doc, isCreate: topRes.isCreate });
    return;
  }
  normalizeRingOn(obj, prefixSegs);
  const found = findPayloadPath(obj, [...prefixSegs, "ring", "subject", "texture"], { unwrapReplacement: true });
  const deletedLeaf = !found
    ? findPayloadPath(obj, [...prefixSegs, "ring", "subject", "-=texture"], { unwrapReplacement: true })
    : null;
  if (!found && !deletedLeaf) return;
  if (found && found.value === undefined) return;

  const rawVal = found ? unwrapOperatorValue(found.value) : null;
  const preferFlat = (found ?? deletedLeaf).key.includes(".");

  if (found && typeof rawVal === "string" && hasVideoExtension(rawVal)) {
    // On a non-recursive update (`recursive: false`) omitting `flags`, injecting
    // `flags.multiple-rings.subjectVideo` makes Foundry replace `doc._source.flags`
    // wholesale via ForcedReplacement — clone existing flags first so nothing is wiped.
    if (preserveExistingFlags && !prefixSegs.length && doc && !hasAnyFlagsInput(obj)) {
      const cloned = cloneExistingFlags(doc);
      if (Object.keys(cloned).length) obj.flags = cloned;
    }
    // Only null `ring.subject.texture` when `subjectVideo` was actually persisted
    // (never silently wipe the video path when a flags container override blocks writing).
    if (writePayloadModuleFlag(obj, prefixSegs, "subjectVideo", rawVal.trim(), preferFlat)) {
      found.container[found.key] = null;
    }
  } else if (preserveExistingFlags && !prefixSegs.length && doc && !hasAnyFlagsInput(obj)) {
    if (hasStoredModuleFlag(doc, "subjectVideo")) {
      const cloned = cloneExistingFlags(doc);
      if (cloned[MODULE_ID] && typeof cloned[MODULE_ID] === "object") {
        delete cloned[MODULE_ID].subjectVideo;
        if (!Object.keys(cloned[MODULE_ID]).length) delete cloned[MODULE_ID];
      }
      obj.flags = cloned;
    }
  } else if (!isCreate) {
    if (!normalizeFlagsOn(obj, prefixSegs)
      && !hasPayloadModuleFlagControl(obj, prefixSegs, "subjectVideo")
      && hasStoredModuleFlag(doc, "subjectVideo")) {
      writeForcedDeletionFlag(obj, prefixSegs, "subjectVideo", preferFlat);
    }
  }
}

/**
 * Clean up empty `flags.multiple-rings.ringAppearance` writes (e.g. selecting
 * "Default" in TokenConfig):
 *  - If the document already had a stored `ringAppearance` flag, turn `""`
 *    into a ForcedDeletion so the flag is cleanly removed from the DB.
 *  - If the document did not have the flag (or during creation), strip the
 *    empty write altogether so untouched tokens never accumulate empty flags.
 */
export function rewriteEmptyRingAppearanceInPayload(obj, { prefix = "", doc = null, isCreate = false, preserveRoot = false } = {}) {
  if (!isPlainPayloadObj(obj)) return;
  const prefixSegs = prefix ? prefix.replace(/\.$/, "").split(".") : [];
  const topRes = resolveTopPrefixTarget(obj, prefixSegs, isCreate);
  if (topRes) {
    if (!topRes.stop) rewriteEmptyRingAppearanceInPayload(topRes.target, { prefix: "", doc, isCreate: topRes.isCreate });
    return;
  }
  if (normalizeFlagsOn(obj, prefixSegs)) return;
  if (hasContainerOverride(obj, prefixSegs)) return;
  const all = findAllPayloadPaths(obj, [...prefixSegs, "flags", MODULE_ID, "ringAppearance"]);
  const winner = all.filter(m => !m.shadowed).at(-1) ?? null;
  if (!winner || isDataFieldOperator(winner.value)) return;
  if (normalizeRingValue(winner.value) !== "") return;

  const preferFlat = winner.key.includes(".");
  const containers = new Set();
  for (const m of all) {
    delete m.container[m.key];
    containers.add(m.container);
  }

  // Avoid leaving an empty nested `{ flags: { "multiple-rings": {} } }` wrapper behind,
  // unless deleting that wrapper would un-shadow an earlier sibling key during expandObjectInPlace.
  for (const container of containers) {
    if (isPlainPayloadObj(container) && !Object.keys(container).length) {
      for (const modFound of findAllPayloadPaths(obj, [...prefixSegs, "flags", MODULE_ID])) {
        if (modFound.value !== container) continue;
        if (shadowsEarlierSiblingOn(modFound.container, modFound.key)) continue;
        delete modFound.container[modFound.key];
        if (isPlainPayloadObj(modFound.container) && !Object.keys(modFound.container).length) {
          for (const flagsFound of findAllPayloadPaths(obj, [...prefixSegs, "flags"])) {
            if (flagsFound.value !== modFound.container) continue;
            if (shadowsEarlierSiblingOn(flagsFound.container, flagsFound.key)) continue;
            delete flagsFound.container[flagsFound.key];
          }
        }
      }
    }
  }

  // On non-recursive updates (`recursive: false`), deleting the sole empty flag
  // must keep an empty top-level replacement (`flags: {}` or `prototypeToken: {}`)
  // so the update does not silently collapse to an `{ _id }` no-op.
  if (preserveRoot) {
    if (!prefixSegs.length && !hasAnyFlagsInput(obj)) {
      obj.flags = {};
    } else if (prefixSegs.length === 1) {
      const rootKey = prefixSegs[0];
      const hasAnyRoot = Object.keys(obj).some(k =>
        k === rootKey || k === `==${rootKey}` || k === `-=${rootKey}`
        || k.startsWith(`${rootKey}.`) || k.startsWith(`==${rootKey}.`)
      );
      if (!hasAnyRoot) obj[rootKey] = {};
    }
  }

  if (!isCreate && hasStoredModuleFlag(doc, "ringAppearance")
    && !hasPayloadModuleFlagControl(obj, prefixSegs, "ringAppearance")) {
    writeForcedDeletionFlag(obj, prefixSegs, "ringAppearance", preferFlat);
  }
}

/**
 * Preload uncached compendium Actor/Scene documents before rewriting update
 * payloads so `hasStoredModuleFlag(doc, ...)` sees existing stored flags.
 */
export async function preloadCompendiumUpdateDocs(documentClass, operation) {
  const packId = operation?.pack;
  const docName = documentClass?.documentName;
  const list = operation?.updates;
  if (!packId || !Array.isArray(list) || !list.length) return;
  if (docName !== "Actor" && docName !== "Scene") return;
  const packCollection = game.packs?.get?.(packId);
  if (!packCollection || typeof packCollection.getDocuments !== "function") return;
  const missingIds = [];
  for (const entry of list) {
    const id = entry?._id;
    if (id && !packCollection.has?.(id)) missingIds.push(id);
  }
  if (missingIds.length) {
    await packCollection.getDocuments({ _id__in: missingIds });
  }
}

export function rewriteSubjectVideoOperation(documentClass, operation, key) {
  const docName = documentClass?.documentName;
  const list = operation?.[key];
  if (!Array.isArray(list)) return;
  // Non-recursive updates (`recursive: false`, e.g. PrototypeTokenConfig "Assign Token")
  // replace top-level fields wholesale rather than merging, so injecting ForcedDeletion
  // inside omitted module flags would leave stray empty `{ flags: { "multiple-rings": {} } }`.
  const nonRecursive = key === "updates" && operation?.recursive === false;
  const isCreate = key === "data" || nonRecursive;
  if (docName === "Token") {
    for (let i = 0; i < list.length; i++) {
      let entry = list[i];
      const materialized = materializeDataModel(entry);
      if (materialized) { entry = materialized; list[i] = entry; }
      const doc = (key === "updates" && entry?._id) ? (operation?.parent?.tokens?.get?.(entry._id) ?? null) : null;
      rewriteSubjectVideoInPayload(entry, { doc, isCreate, preserveExistingFlags: nonRecursive && Boolean(doc) });
      rewriteEmptyRingAppearanceInPayload(entry, { doc, isCreate, preserveRoot: nonRecursive });
    }
  } else if (docName === "Actor") {
    const packCollection = operation?.pack ? (game.packs?.get?.(operation.pack) ?? null) : null;
    for (let i = 0; i < list.length; i++) {
      let entry = list[i];
      const materialized = materializeDataModel(entry);
      if (materialized) { entry = materialized; list[i] = entry; }
      let actor = null;
      if (!isCreate && entry?._id) {
        if (packCollection) actor = packCollection.get?.(entry._id) ?? null;
        else actor = operation?.parent?.actors?.get?.(entry._id) ?? game.actors?.get?.(entry._id) ?? null;
      }
      const proto = actor?.prototypeToken ?? null;
      rewriteSubjectVideoInPayload(entry, { prefix: "prototypeToken", doc: proto, isCreate });
      rewriteEmptyRingAppearanceInPayload(entry, { prefix: "prototypeToken", doc: proto, isCreate, preserveRoot: nonRecursive });
    }
  } else if (docName === "Scene") {
    const packCollection = operation?.pack ? (game.packs?.get?.(operation.pack) ?? null) : null;
    for (let i = 0; i < list.length; i++) {
      let sceneEntry = list[i];
      const materialized = materializeDataModel(sceneEntry);
      if (materialized) { sceneEntry = materialized; list[i] = sceneEntry; }
      const { tokens: rawTokens, replaced: tokensReplaced } = extractSceneTokensUpdate(sceneEntry);
      if (!Array.isArray(rawTokens)) continue;
      let existingScene = null;
      if (!isCreate && !tokensReplaced && sceneEntry?._id) {
        existingScene = packCollection
          ? (packCollection.get?.(sceneEntry._id) ?? null)
          : (game.scenes?.get?.(sceneEntry._id) ?? null);
      }
      for (const tok of rawTokens) {
        if (!tok || typeof tok !== "object") continue;
        const doc = (!isCreate && !tokensReplaced && tok?._id) ? (existingScene?.tokens?.get?.(tok._id) ?? null) : null;
        const tokCreate = isCreate || tokensReplaced || !doc;
        rewriteSubjectVideoInPayload(tok, { doc, isCreate: tokCreate });
        rewriteEmptyRingAppearanceInPayload(tok, { doc, isCreate: tokCreate });
      }
    }
  }
}
