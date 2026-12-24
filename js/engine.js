// The rules engine. Given a build (the player's picks) and a content pack, it works out
// every decision the player still has to make and the character those picks produce.
// It never mutates the build; the UI re-runs resolve() after every change.
import {
  ABILITY_KEYS, ABILITIES, SKILLS, STANDARD_ARRAY, POINT_BUY, STANDARD_LANGUAGES,
  mod, profBonus, pactSlots, maxSpellLevel, multiclassSlots, WEAPONS, weaponProficient, weaponChoices,
} from "./rules.js";

// Capitalize each word ("alchemist's supplies" -> "Alchemist's Supplies", not "Alchemist'S").
export const titleCase = s => String(s ?? "").replace(/[_-]+/g, " ").replace(/(^|[\s(\/])(\w)/g, (_, pre, c) => pre + c.toUpperCase());

export function emptyBuild() {
  return {
    level: 1,         // total character level; always the sum of classes[].level once a class is picked
    classes: [],      // [{ id, level, subclass }]; the first entry is the starting class
    background: null,
    species: null,
    abilities: { method: "standard", scores: {} },
    choices: {},      // decision key -> array of values (or an object for ability increases)
    equipment: {},    // "class" | "background" -> option label
    languages: [],
    overrides: false, // DM override acknowledged on the review step
  };
}

// The character's own snapshot fills in anything the loaded pack no longer has (homebrew, renamed notes).
export function mergeContent(contentPack, snapshot = {}) {
  const out = { ...contentPack };
  for (const bucket of new Set([...Object.keys(snapshot), ...Object.keys(contentPack)])) {
    if (bucket === "meta") continue;
    out[bucket] = { ...(snapshot[bucket] ?? {}), ...(contentPack[bucket] ?? {}) };
  }
  return out;
}

// The content a character file keeps: every entry its build uses.
export function snapshotFor(res, pack) {
  const snapshot = {};
  for (const [bucket, ids] of Object.entries(res.sources)) {
    snapshot[bucket] = Object.fromEntries([...ids].filter(id => pack[bucket]?.[id]).map(id => [id, pack[bucket][id]]));
  }
  return snapshot;
}

// ---------- classes ----------
// Builds made before multiclassing stored one `class`/`subclass` plus `level`. This turns either
// shape into the current one without touching the original object.
export function normalizeBuild(build) {
  const b = { ...emptyBuild(), ...build };
  if (!Array.isArray(build.classes)) {
    b.classes = build.class ? [{ id: build.class, level: clampLevel(build.level), subclass: build.subclass ?? null }] : [];
  } else {
    b.classes = b.classes.filter(c => c?.id).map(c => ({ id: c.id, level: clampLevel(c.level), subclass: c.subclass ?? null }));
  }
  delete b.class;
  delete b.subclass;
  b.level = b.classes.length ? b.classes.reduce((n, c) => n + c.level, 0) : clampLevel(b.level);
  return b;
}

const clampLevel = n => Math.min(20, Math.max(1, Math.floor(Number(n) || 1)));

export const startingClass = build => normalizeBuild(build).classes[0] ?? null;

// Pick the starting class. Its level absorbs whatever the other classes don't use.
export function setStartingClass(build, id) {
  const b = normalizeBuild(build);
  const others = b.classes.slice(1).filter(c => c.id !== id);
  const used = others.reduce((n, c) => n + c.level, 0);
  b.classes = [{ id, level: Math.max(1, b.level - used), subclass: b.classes[0]?.id === id ? b.classes[0].subclass : null }, ...others];
  return normalizeBuild(b);
}

// Change the total level. The starting class takes up the difference.
export function setTotalLevel(build, total) {
  const b = normalizeBuild(build);
  total = clampLevel(total);
  if (!b.classes.length) return { ...b, level: total };
  const used = b.classes.slice(1).reduce((n, c) => n + c.level, 0);
  b.classes[0].level = Math.max(1, total - used);
  return normalizeBuild(b);
}

export function setSubclass(build, classId, subclassId) {
  const b = normalizeBuild(build);
  const c = b.classes.find(x => x.id === classId);
  if (c) c.subclass = subclassId;
  return b;
}

// Creation wizard: add a class at level 1, taking that level from the starting class.
export function addClass(build, id) {
  const b = normalizeBuild(build);
  if (!b.classes.length || b.classes[0].level < 2 || b.classes.some(c => c.id === id)) return b;
  b.classes[0].level -= 1;
  b.classes.push({ id, level: 1, subclass: null });
  return normalizeBuild(b);
}

// Remove an added class; its levels go back to the starting class.
export function removeClass(build, index) {
  const b = normalizeBuild(build);
  if (index < 1 || index >= b.classes.length) return b;
  const [gone] = b.classes.splice(index, 1);
  b.classes[0].level += gone.level;
  return normalizeBuild(b);
}

// Swap which class an added slot is, keeping its levels. Choices made for the old class stay in
// build.choices under its own keys, harmlessly, in case the player switches back.
export function changeClass(build, index, id) {
  const b = normalizeBuild(build);
  if (index < 1 || index >= b.classes.length || b.classes.some(c => c.id === id)) return b;
  b.classes[index] = { id, level: b.classes[index].level, subclass: null };
  return normalizeBuild(b);
}

// Set an added class's level without changing the total: the starting class gives or takes the difference.
export function setClassLevel(build, index, level) {
  const b = normalizeBuild(build);
  if (index < 1 || index >= b.classes.length) return b;
  const room = b.classes[0].level + b.classes[index].level - 1; // starting class keeps at least 1
  const next = Math.min(room, clampLevel(level));
  b.classes[0].level += b.classes[index].level - next;
  b.classes[index].level = next;
  return normalizeBuild(b);
}

// Level Up: one more level in a class the character has, or level 1 in a new one.
export function levelUp(build, id) {
  const b = normalizeBuild(build);
  const c = b.classes.find(x => x.id === id);
  if (c) c.level += 1;
  else b.classes.push({ id, level: 1, subclass: null });
  return normalizeBuild(b);
}

// What stops this build from taking (or keeping) `id` alongside its other classes, or null.
// Taking a new class needs the prerequisite of the new class AND of every current class.
export function multiclassBlockers(build, pack, id, scores) {
  const b = normalizeBuild(build);
  const ids = [...new Set([...b.classes.map(c => c.id), id])];
  if (ids.length < 2) return [];
  return ids.map(cid => {
    const cls = pack.classes?.[cid];
    const problem = cls && multiclassProblem(cls, scores);
    return problem ? `${cls.name} needs ${problem}` : null;
  }).filter(Boolean);
}

// Multiclassing prerequisites: `ability` passes if ANY listed score is high enough,
// `ability_all` only if EVERY listed score is.
function multiclassProblem(cls, scores) {
  const p = cls?.multiclass?.prereq;
  if (!p) return null;
  const short = Object.entries(p.ability_all ?? {}).filter(([a, v]) => (scores[a] ?? 0) < v);
  const any = Object.entries(p.ability ?? {});
  const anyOk = !any.length || any.some(([a, v]) => (scores[a] ?? 0) >= v);
  if (!short.length && anyOk) return null;
  const parts = [];
  if (short.length) parts.push(short.map(([a, v]) => `${ABILITIES[a]} ${v}`).join(" and "));
  if (!anyOk) parts.push(any.map(([a, v]) => `${ABILITIES[a]} ${v}`).join(" or "));
  return parts.join(", plus ");
}

// ---------- resolve ----------
// Two passes: the first finds the ability increases, the second evaluates formulas
// (resource maximums, bonuses) against the final ability scores.
// `extras.items` are the magic items the sheet has active (equipped, and attuned when needed):
// [{ key, entry }]. `extras.effects` are spell effects turned on during play (Bless, Mage Armor):
// [{ key, entry: { name, grants } }]. `extras.states` are the `while:` states switched on during play
// ("Raging", "in Large Form"): what depends on them then applies for real. The builder never passes these.
export function resolve(build, pack, extras = {}) {
  build = normalizeBuild(build);
  const first = resolvePass(build, pack, null, extras);
  // The second pass also knows every proficiency the first found, so a skill pick can tell what
  // the character already has from anywhere (a background's Skilled feat comes before class skills).
  return resolvePass(build, pack, finalScores(build, first), extras, first);
}

function resolvePass(build, pack, scores, extras = {}, prior = null) {
  const out = {
    decisions: { class: [], background: [], species: [], abilities: [], spells: [], details: [], items: [], effects: [] },
    features: [], proficiencies: { skill: [], save: [], armor: [], weapon: [], tool: [], language: [] },
    expertise: [], stats: {}, resources: {}, spells: [], feats: [], warnings: [], missing: new Set(), steadyConcentration: new Set(),
    asi: [], notes: [], acFormulas: [], conditionalStats: [], advantages: [], resistances: [], unarmed: [], damageBonuses: [],
    bonusList: [], abilityMods: [], weapons: [], armorItems: [], acMin: [], statMult: {}, toggles: [], masteries: [],
    sources: { classes: new Set(), subclasses: new Set(), species: new Set(), backgrounds: new Set(), feats: new Set(), spells: new Set(), items: new Set() },
  };
  const level = Math.min(20, Math.max(1, build.level || 1));
  const ctx = { build, pack, out, level, prior, states: new Set(extras.states ?? []), scores: scores ?? Object.fromEntries(ABILITY_KEYS.map(a => [a, baseScores(build)[a] ?? 10])) };

  // Species first (2024 order is class, background, species, but nothing depends on order here).
  const species = build.species && pack.species?.[build.species];
  if (species) {
    out.sources.species.add(species.id ?? build.species);
    const scope = newScope({ path: `species.${build.species}`, step: "species", label: species.name, levelWord: "character" });
    out.stats.speed = species.speed;
    out.stats.creature_type = species.creature_type;
    const sizes = [].concat(species.size ?? []);
    if (sizes.length > 1) {
      walk(ctx, [{ type: "choice", id: "size", label: "Size", choose: 1, from: sizes, each: { type: "stat", stat: "size" } }], scope, out.decisions.species);
    } else out.stats.size = sizes[0];
    walk(ctx, species.grants, scope, out.decisions.species);
  }

  const bg = build.background && pack.backgrounds?.[build.background];
  if (bg) {
    out.sources.backgrounds.add(build.background);
    const scope = newScope({ path: `background.${build.background}`, step: "background", label: bg.name, levelWord: "character" });
    walk(ctx, bg.grants, scope, out.decisions.background);
  }

  // Classes in the order taken. Only the first (starting) class gives its full proficiencies.
  build.classes.forEach((entry, i) => {
    const cls = pack.classes?.[entry.id];
    if (cls) walkClass(ctx, cls, entry, i === 0);
  });

  // Magic items: their grants work like a feat's; a weapon or armor block adds an attack or sets AC.
  for (const it of extras.items ?? []) {
    const e = it.entry;
    if (!e) continue;
    const scope = newScope({ path: `item.${it.key}`, step: "items", label: e.name, levelWord: "character" });
    walk(ctx, e.grants, scope, out.decisions.items);
    // "Any weapon" items (Weapon +1, Trick Weapon): the attack uses the weapon picked on the sheet,
    // with the item's own bonus and extras. Until one is picked there's no attack row.
    const fits = weaponChoices(e);
    if (fits) {
      const bw = fits.includes(it.base) ? WEAPONS[it.base] : null;
      if (bw) out.weapons.push({ ...(e.weapon ?? {}), base: it.base, name: `${e.name} (${it.base})`, source: e.name,
        damage: bw.damage, damage_type: bw.damageType, ability: bw.finesse ? "finesse" : bw.range === "ranged" ? "dex" : "str",
        properties: [bw.properties, bw.mastery ? `Mastery: ${bw.mastery}` : ""].filter(Boolean).join(", ") });
    } else if (e.weapon) out.weapons.push({ ...e.weapon, name: e.weapon.name ?? e.name, source: e.name });
    if (e.armor) out.armorItems.push({ ...e.armor, name: e.name, source: e.name });
  }

  // Spell effects active on the character: their grants work the same way.
  for (const fx of extras.effects ?? []) {
    if (!fx.entry) continue;
    const scope = newScope({ path: `effect.${fx.key}`, step: "effects", label: fx.entry.name, levelWord: "character" });
    walk(ctx, fx.entry.grants, scope, out.decisions.effects);
  }

  // Core rule: Common plus two standard languages.
  out.proficiencies.language.push({ value: "Common", source: "Every character" });
  const langKey = "core/languages";
  const langs = asArray(build.choices[langKey]);
  out.decisions.details.push(makeDecision({
    key: langKey, kind: "choice", step: "details", source: "Every character", label: "Languages",
    choose: 2, value: langs, options: STANDARD_LANGUAGES.map(l => ({ value: l, label: l })),
    note: "You know Common plus two languages of your choice.",
  }));
  for (const l of langs) out.proficiencies.language.push({ value: l, source: "Languages" });

  computeWarnings(ctx);
  return out;
}

function newScope({ path, step, label, levelWord, params = {}, classLevel = null }) {
  return { path, step, label, levelWord, params, classLevel, choices: new Map() };
}

const asArray = v => (Array.isArray(v) ? v : v == null ? [] : [v]);

function resolveRef(v, scope) {
  if (typeof v !== "string" || !v.startsWith("$")) return v;
  const [kind, name] = v.slice(1).split(".");
  if (kind === "param") return scope.params?.[name];
  if (kind === "choice") {
    const val = scope.choices.get(name);
    return Array.isArray(val) && val.length === 1 ? val[0] : val;
  }
  return undefined;
}

function walkClass(ctx, cls, entry, starting) {
  const { pack, out } = ctx;
  const id = entry.id, level = entry.level;
  out.sources.classes.add(id);
  const scope = newScope({ path: `class.${id}`, step: "class", label: cls.name, levelWord: "class", classLevel: level });
  scope.castAbility = cls.spellcasting?.ability;
  scope.cls = cls;
  scope.starting = starting;
  // A starting class gives everything in its proficiencies block. A class added later gives only
  // its multiclass block: no saving throws, and only the armor, weapons, tools and skills listed there.
  const p = starting ? (cls.proficiencies ?? {}) : (cls.multiclass?.proficiencies ?? {});
  const source = starting ? cls.name : `${cls.name} (multiclass)`;
  if (starting) for (const s of p.saves ?? []) out.proficiencies.save.push({ value: s, source });
  for (const a of p.armor ?? []) out.proficiencies.armor.push({ value: a, source });
  for (const w of p.weapons ?? []) out.proficiencies.weapon.push({ value: w, source });
  for (const t of p.tools ?? []) out.proficiencies.tool.push({ value: t, source });
  if (p.skills) {
    walk(ctx, [{ type: "choice", id: starting ? "skills" : "multiclass_skills", label: `${cls.name} skills`, choose: p.skills.choose, from: p.skills.from, each: { type: "proficiency", kind: "skill" } }],
      scope, out.decisions.class);
  }
  if (!starting && p.tool_choice) {
    walk(ctx, [{ type: "choice", id: "multiclass_tools", label: `${cls.name} tools`, choose: p.tool_choice.choose, from: p.tool_choice.from, each: { type: "proficiency", kind: "tool" } }],
      scope, out.decisions.class);
  }

  for (let l = 1; l <= level; l++) {
    const grants = cls.levels?.[l] ?? [];
    walk(ctx, grants, { ...scope, at: l }, out.decisions.class, l);
  }

  // Subclass
  const subLevel = cls.subclass_level ?? 3;
  if (level >= subLevel) {
    const subs = Object.entries(pack.subclasses ?? {}).filter(([, s]) => s.class === id);
    const key = `class.${id}/subclass`;
    const chosen = entry.subclass && pack.subclasses?.[entry.subclass]?.class === id ? entry.subclass : null;
    out.decisions.class.push(makeDecision({
      key, kind: "subclass", step: "class", source: cls.name, level: subLevel, label: `${cls.name} subclass`, choose: 1,
      value: chosen ? [chosen] : [],
      options: subs.map(([id, s]) => ({ value: id, label: s.name, text: s.text, link: `#/subclasses/${id}` })),
    }));
    if (chosen) {
      const sub = pack.subclasses[chosen];
      out.sources.subclasses.add(chosen);
      const subScope = newScope({ path: `subclass.${chosen}`, step: "class", label: sub.name, levelWord: "class", classLevel: level });
      subScope.castAbility = cls.spellcasting?.ability;
      subScope.cls = cls;
      subScope.starting = starting;
      const parent = out.decisions.class.at(-1).children;
      for (let l = 1; l <= level; l++) walk(ctx, sub.levels?.[l] ?? [], subScope, parent, l);
    }
  }

  // Class spells the player picks: cantrips and prepared spells from the class table.
  const sc = cls.spellcasting;
  if (sc && sc.progression !== "none") {
    const t = cls.table ?? {};
    const cantrips = t.cantrips?.[level - 1] ?? 0;
    const prepared = t.prepared?.[level - 1] ?? 0;
    const maxLvl = maxSpellLevel(sc.progression, level);
    const castWith = { type: "spells", cast_ability: sc.ability, class_spell: true };
    const named = ctx.build.classes.length > 1 ? `${cls.name} ` : "";
    if (cantrips) walk(ctx, [{ type: "choice", id: "class_cantrips", label: named ? `${named}cantrips` : "Cantrips", choose: cantrips, from: { pool: "spells", lists: sc.list, level: 0, exclude_known: true }, each: castWith }],
      { ...scope, step: "spells" }, out.decisions.spells);
    if (prepared && maxLvl) walk(ctx, [{ type: "choice", id: "class_prepared", label: `${named}${named ? "prepared spells" : "Prepared spells"}`, choose: prepared, swap: "long_rest",
      from: { pool: "spells", lists: sc.list, min_level: 1, max_level: maxLvl, exclude_known: true }, each: castWith }],
      { ...scope, step: "spells" }, out.decisions.spells);
  }
}

// Walk a list of grants. `into` collects decisions; nested decisions go into a parent's children.
function walk(ctx, grants, scope, into, classLevel = null) {
  for (const g of grants ?? []) {
    if (!g || typeof g !== "object") continue;
    if (g.at_level && g.at_level > (scope.classLevel ?? ctx.level)) continue;
    if (g.starting_only && scope.starting === false) continue; // core traits a multiclassed class doesn't give
    apply(ctx, g, scope, into, classLevel);
  }
}

function sourceLabel(scope, classLevel) {
  return classLevel ? `${scope.label}, level ${classLevel}` : scope.label;
}

function apply(ctx, g, scope, into, classLevel) {
  const { out } = ctx;
  const source = sourceLabel(scope, classLevel);
  // `while: Shifted` on a stat or bonus (not a feature): it only counts while that state is switched
  // on. A feature with the same `while` gives the sheet its toggle (Shifter: +10 ft Speed while shifted).
  if (g.while && g.type !== "feature" && g.type !== "choice" && !ctx.states.has(g.while)) return;
  switch (g.type) {
    case "feature": {
      // Features marked unique (Extra Attack, Unarmored Defense) don't stack when two classes give them.
      if (g.unique && out.features.some(f => f.name === g.name)) {
        out.notes.push({ text: `${g.name} from ${source} doesn't stack with the one you already have.` });
        break;
      }
      const variant = g.by_choice ? asArray(scope.choices.get(g.by_choice))[0] : null;
      const lvl = scope.classLevel ?? ctx.level;
      // `while: Raging`: this only applies in that state. The sheet lists each state as a toggle; once
      // it's on, the resistances, advantages and damage below count for real.
      const cond = g.while ?? null;
      if (cond && !out.toggles.some(t => t.state === cond)) out.toggles.push({ state: cond, name: g.name, source, key: `${scope.path}/${g.name}`, on: ctx.states.has(cond) });
      const live = w => (w && ctx.states.has(w) ? null : w);
      const stats = (g.stats ?? []).map(st => ({ label: st.label, value: evalTemplate(st.value, ctx, scope) }));
      const die = g.dice ? diceAt(g.dice, lvl) : null;
      out.features.push({
        name: g.name, text: variant && g.variants ? g.variants[variant] : g.text, source,
        action: g.action, uses: g.uses ? { ...g.uses, max: evalFormula(g.uses.max, ctx, scope) } : null,
        dice: g.dice, die, stats, while: cond, bonus: g.bonus, key: `${scope.path}/${g.name}`, level: classLevel ?? null,
      });
      // `picks: <choice id>` lists what was picked in that choice on the feature (Artificer plans, a stored spell).
      if (g.picks) {
        const vals = asArray(scope.choices.get(g.picks));
        out.features[out.features.length - 1].picks = vals.map(v => ctx.pack.items?.[v] ? { value: v, label: ctx.pack.items[v].name, link: `#/items/${v}` }
          : ctx.pack.spells?.[v] ? { value: v, label: ctx.pack.spells[v].name, link: `#/spells/${v}` } : { value: v, label: prettyValue(v) });
        // item_plans: the picks are magic item plans; the sheet's item picker offers them and counts what you make.
        if (g.item_plans) out.itemPlans = { plans: vals, max: evalFormula(g.item_plans.max ?? 0, ctx, scope) ?? 0, name: g.name };
      }
      // Concentration on these spells can't be broken by taking damage (Cartographer: Faerie Fire).
      for (const id of asArray(g.steady_concentration)) out.steadyConcentration.add(id);
      // Attacks with magic weapons may use this ability instead (Battle Smith: Intelligence).
      if (g.magic_weapon_ability) out.magicWeaponAbility = g.magic_weapon_ability;
      for (const a of g.advantage ?? []) out.advantages.push({ ...a, source: g.name, while: live(a.while ?? cond) });
      if (g.resistances?.length) out.resistances.push({ damage: g.resistances, source: g.name, while: live(cond) });
      if (g.unarmed_strike) out.unarmed.push({ source: g.name, die: evalTemplate(g.unarmed_strike.die, ctx, scope), abilities: g.unarmed_strike.abilities ?? ["str"] });
      if (g.damage_bonus) out.damageBonuses.push({ source: g.name, value: evalFormula(g.damage_bonus.value, ctx, scope), abilities: g.damage_bonus.abilities ?? null, while: live(cond) });
      if (g.bonus?.checks) (out.bonuses ??= []).push({ checks: g.bonus.checks, value: evalFormula(g.bonus.value, ctx, scope), source: g.name });
      if (g.bonus?.initiative != null) out.initiativeBonus = (out.initiativeBonus ?? 0) + (evalFormula(g.bonus.initiative, ctx, scope) ?? 0);
      break;
    }
    case "proficiency":
      for (const v of g.values ?? []) out.proficiencies[g.kind]?.push({ value: v, source });
      break;
    case "expertise":
      for (const v of g.values ?? []) out.expertise.push({ value: v, source });
      break;
    case "stat": {
      const v = resolveRef(g.value, scope);
      // Bonuses that only apply out of armor (Unarmored Movement, Fast Movement) are still added here;
      // the sheet takes them back off when its armor toggles say they don't apply.
      if (g.requires) out.conditionalStats.push({ stat: g.stat, value: v, requires: g.requires, source });
      const cur = out.stats[g.stat];
      if (g.mode === "multiply") { out.statMult[g.stat] = (out.statMult[g.stat] ?? 1) * v; break; } // Haste, Slow: applied last
      if (g.mode === "max") out.stats[g.stat] = Math.max(cur ?? 0, v);
      else if (g.mode === "add") out.stats[g.stat] = (cur ?? 0) + v;
      else out.stats[g.stat] = v;
      break;
    }
    case "ac_formula":
      out.acFormulas.push({ name: g.name ?? source, base: g.base ?? 10, add: g.add ?? [], armor: g.armor ?? "none", shield: g.shield !== false, source });
      break;
    case "resource":
      out.resources[g.id] = { ...out.resources[g.id], ...g, max: evalFormula(g.max, ctx, scope), source,
        short_rest_regain: g.short_rest_regain != null ? evalFormula(g.short_rest_regain, ctx, scope) : out.resources[g.id]?.short_rest_regain };
      break;
    case "spells":
      for (const id of g.ids ?? []) addSpell(ctx, id, g, scope, source);
      break;
    case "asi":
      applyAsi(ctx, g, scope, into, source);
      break;
    case "bonus": {
      // A flat bonus: to ac, saves, checks, initiative, spell_attack, spell_dc, hp_max, attack or damage.
      // A dice value ("1d4", "-1d4") is rolled at the table: Bless, Bane, Divine Favor. `attack_rolls`
      // means every attack roll (weapons, Unarmed Strike, spells); `attack` only weapon attacks.
      const dice = typeof g.value === "string" && /^[+-]?\d*d\d+$/i.test(g.value.trim()) ? g.value.trim() : null;
      out.bonusList.push({ to: g.to, value: dice ? 0 : evalFormula(g.value ?? 0, ctx, scope) ?? 0, dice, damage_type: g.damage_type ?? null, note: g.note ?? null, unarmed: !!g.unarmed, unskilled: !!g.unskilled,
        abilities: g.abilities ?? null, skills: g.skills ?? null, requires: g.requires ?? null, source: scope.label });
      break;
    }
    case "weapon_mastery":
      // Mastery of named weapon kinds: { type: weapon_mastery, values: [Longsword] }
      for (const v of g.values ?? []) out.masteries.push({ weapon: v, property: WEAPONS[v]?.mastery ?? null, source });
      break;
    case "ac_min":
      // "Your AC can't be less than 17" (Barkskin).
      out.acMin.push({ value: evalFormula(g.value ?? 10, ctx, scope) ?? 10, source: scope.label });
      break;
    case "ability":
      // Set a score to at least a number (Belt of Giant Strength) or raise it, past 20 up to `max` (Manual of Gainful Exercise).
      out.abilityMods.push({ ability: g.ability, set: g.set ?? null, add: g.add ?? null, max: g.max ?? null, source: scope.label });
      break;
    case "feat":
      applyFeat(ctx, g.id, Object.fromEntries(Object.entries(g.params ?? {}).map(([k, v]) => [k, resolveRef(v, scope)])), scope, into, source);
      break;
    case "subclass":
      break; // handled in walkClass so subclass features can nest under the pick
    case "choice":
      applyChoice(ctx, g, scope, into, classLevel, source);
      break;
  }
}

function addSpell(ctx, id, g, scope, source) {
  const { out, pack } = ctx;
  const entry = pack.spells?.[id];
  if (!entry) out.missing.add(`spells:${id}`);
  else out.sources.spells.add(id);
  const ability = resolveRef(g.cast_ability, scope) || scope.castAbility || null;
  out.spells.push({
    id, name: entry?.name ?? titleCase(id), level: entry?.level ?? null, source,
    always_prepared: !!g.always_prepared,
    free_cast: g.free_cast ? { ...g.free_cast, uses: evalFormula(g.free_cast.uses ?? 1, ctx, scope) } : null,
    cast_ability: ability || null, class_spell: !!g.class_spell,
    fixed_dc: g.dc ?? null, fixed_attack: g.attack ?? null, // items that cast with their own numbers
    from_item: scope.path.startsWith("item."), // cast from the item (its charges), not with spell slots
  });
}

function applyAsi(ctx, g, scope, into, source) {
  const key = `${scope.path}/asi`;
  const value = ctx.build.choices[key] ?? null;
  const d = makeDecision({
    key, kind: "asi", step: scope.step === "background" ? "abilities" : scope.step, source,
    label: g.mode === "background" ? `${scope.label} ability scores` : "Ability score increase",
    asi: { mode: g.mode, abilities: g.abilities, points: g.points, max_per_ability: g.max_per_ability, cap: g.cap ?? 20 },
    value,
  });
  d.complete = asiComplete(d.asi, value);
  ctx.out.asi.push(d);
  // Background increases are made on the ability scores step, everything else inline.
  if (g.mode === "background") ctx.out.decisions.abilities.push(d);
  else into.push(d);
}

export function asiIncrements(asi, value) {
  const inc = {};
  if (!value) return inc;
  if (asi.mode === "background") {
    if (value.mode === "2/1") { if (value.plus2) inc[value.plus2] = 2; if (value.plus1) inc[value.plus1] = (inc[value.plus1] ?? 0) + 1; }
    if (value.mode === "1/1/1") for (const a of asi.abilities ?? []) inc[a] = 1;
  } else {
    for (const a of ABILITY_KEYS) if (value[a]) inc[a] = value[a];
  }
  return inc;
}

function asiComplete(asi, value) {
  if (!value) return false;
  if (asi.mode === "background") {
    if (value.mode === "1/1/1") return true;
    return value.mode === "2/1" && !!value.plus2 && !!value.plus1 && value.plus2 !== value.plus1;
  }
  const spent = ABILITY_KEYS.reduce((n, a) => n + (value[a] ?? 0), 0);
  return spent === asi.points;
}

function applyFeat(ctx, id, params, scope, into, source) {
  const { out, pack } = ctx;
  const feat = pack.feats?.[id];
  if (!feat) { out.missing.add(`feats:${id}`); return; }
  out.sources.feats.add(id);
  const featScope = newScope({ path: `${scope.path}>feat.${id}`, step: scope.step, label: feat.name, levelWord: "character", params });
  featScope.cls = scope.cls;
  out.feats.push({ id, name: feat.name, source, params, prereq: feat.prereq, key: featScope.path });
  walk(ctx, feat.grants, featScope, into);
}

function queryOptions(ctx, q, scope) {
  const { pack, out } = ctx;
  const val = k => resolveRef(q[k], scope);
  if (q.pool === "skills") {
    // proficient: true/false and expertise: true/false filter on what the character has so far,
    // e.g. Skill Expert's Expertise pick lists only skills you're proficient in without Expertise.
    const prof = new Set(out.proficiencies.skill.map(x => x.value));
    const exp = new Set(out.expertise.map(x => x.value));
    const options = Object.keys(SKILLS)
      .filter(n => q.proficient == null || prof.has(n) === !!q.proficient)
      .filter(n => q.expertise == null || exp.has(n) === !!q.expertise)
      .map(n => ({ value: n, label: n }));
    // Expertise picks from skills you're proficient in, so it's empty until those are chosen.
    return { options, waiting: !options.length && q.proficient ? "Choose your skill proficiencies first." : null };
  }
  if (q.pool === "weapons") {
    // The 2024 weapon table. range: melee|ranged, category: simple|martial, proficient: true = only
    // weapons the character is proficient with (Rogue, Paladin, Ranger Weapon Mastery).
    const profs = (ctx.prior ?? out).proficiencies.weapon.map(x => x.value);
    return {
      options: Object.entries(WEAPONS)
        .filter(([, w]) => !q.range || w.range === q.range)
        .filter(([, w]) => !q.category || w.category === q.category)
        .filter(([n]) => !q.proficient || weaponProficient(n, profs))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([n, w]) => ({ value: n, label: n, sub: `${w.mastery} · ${titleCase(w.category)} ${w.range}` })),
    };
  }
  if (q.pool === "spells") {
    const lists = asArray(val("lists")).filter(Boolean);
    if (q.lists && !lists.length) return { options: [], waiting: "Choose a spell list first." };
    const alwaysHave = new Set(out.spells.filter(s => s.always_prepared || s.level === 0).map(s => s.id));
    const have = new Set(out.spells.map(s => s.id));
    return {
      options: Object.entries(pack.spells ?? {})
        .filter(([, s]) => !lists.length || asArray(s.lists).some(l => lists.includes(l)))
        .filter(([, s]) => q.level == null || s.level === q.level)
        .filter(([, s]) => q.min_level == null || s.level >= q.min_level)
        .filter(([, s]) => q.max_level == null || s.level <= q.max_level)
        .filter(([, s]) => q.ritual == null || !!s.ritual === !!q.ritual)
        .filter(([id]) => !(q.exclude_known && alwaysHave.has(id)))
        .sort(([, a], [, b]) => (a.level - b.level) || a.name.localeCompare(b.name))
        .map(([id, s]) => ({ value: id, label: s.name, sub: s.level === 0 ? `${s.school ?? ""} cantrip` : `Level ${s.level} ${String(s.school ?? "").toLowerCase()}`, link: `#/spells/${id}`, level: s.level, note: have.has(id) ? "You already know this spell" : null })),
    };
  }
  if (q.pool === "feats") {
    const taken = new Set(out.feats.map(f => f.id));
    // 2024 rules: a General feat slot (levels 4, 8, 12, 16) can take any feat you qualify for,
    // which includes Origin feats. A list of categories is also accepted.
    const cats = !q.category ? null : q.category === "general" ? ["general", "origin"] : [].concat(q.category);
    return {
      options: Object.entries(pack.feats ?? {})
        .filter(([, f]) => !cats || cats.includes(f.category))
        .sort(([, a], [, b]) => a.name.localeCompare(b.name))
        .map(([id, f]) => ({
          value: id, label: f.name, text: f.text, link: `#/feats/${id}`,
          note: taken.has(id) && !f.repeatable ? "You already have this feat" : prereqProblem(ctx, f.prereq),
        })),
    };
  }
  if (q.pool === "items") {
    // Magic items, in tiers that open up by class level (the Artificer's Replicate Magic Item plans).
    // Each tier names items (ids) and/or a whole kind (any: { rarity, item_type, not_types }); only
    // tiers at or below the class's level are offered, each as its own group in the list.
    const lvl = scope.classLevel ?? ctx.level;
    const items = pack.items ?? {};
    const tiers = q.tiers ?? [{ level: 0, ids: q.ids, any: q.any }];
    const seen = new Set(), options = [];
    const kind = e => `${titleCase(String(e.rarity ?? "").replace(/_/g, " "))} ${e.item_type ?? "item"}${e.attunement ? ", attunement" : ""}`.trim();
    for (const t of tiers) {
      if ((t.level ?? 0) > lvl) continue;
      const named = asArray(t.ids).filter(id => items[id]);
      const any = t.any ? Object.keys(items).filter(id => {
        const e = items[id];
        return (!t.any.rarity || e.rarity === t.any.rarity) && (!t.any.item_type || e.item_type === t.any.item_type)
          && !asArray(t.any.not_types).includes(e.item_type)
          && !(t.any.not_cursed && /\*\*Curse\.\*\*|\bthis [\w' -]{0,30}\bis cursed\b/i.test(e.text ?? "")); // a cursed item, not one that curses others
      }).sort((a, b) => items[a].name.localeCompare(items[b].name)) : [];
      const add = (id, group) => { if (seen.has(id)) return; seen.add(id); options.push({ value: id, label: items[id].name, sub: kind(items[id]), link: `#/items/${id}`, group }); };
      named.forEach(id => add(id, t.label ?? `Level ${t.level}+ plans`));
      any.forEach(id => add(id, t.any_label ?? `Any ${String(t.any.rarity ?? "").replace(/_/g, " ")} ${t.any.item_type ?? "item"} (level ${t.level}+)`));
    }
    return { options };
  }
  const bucket = { species: "species", backgrounds: "backgrounds", classes: "classes" }[q.pool];
  return { options: Object.entries(pack[bucket] ?? {}).map(([id, e]) => ({ value: id, label: e.name })) };
}

function prereqProblem(ctx, prereq) {
  if (!prereq) return null;
  if (prereq.level && ctx.level < prereq.level) return `Requires level ${prereq.level}`;
  if (prereq.ability) {
    const scores = baseScores(ctx.build);
    const ok = Object.entries(prereq.ability).some(([a, v]) => (scores[a] ?? 0) >= v);
    if (!ok) return `Requires ${Object.entries(prereq.ability).map(([a, v]) => `${ABILITIES[a]} ${v}`).join(" or ")}`;
  }
  return null;
}

function applyChoice(ctx, g, scope, into, classLevel, source) {
  const { build } = ctx;
  const key = `${scope.path}/${g.id}`;
  let options = [], waiting = null;
  if (Array.isArray(g.from)) options = g.from.map(v => ({ value: v, label: prettyValue(v) }));
  else if (g.from) ({ options, waiting } = queryOptions(ctx, g.from, scope));
  else if (g.options) options = g.options.map(o => ({ value: o.id, label: o.name, text: o.text, prereq: o.prereq ?? null }));
  const choose = Math.max(0, typeof g.choose === "string" ? evalFormula(g.choose, ctx, scope) ?? 1 : g.choose ?? 1);
  // An option's prerequisite is shown as a note (warn, don't block): a minimum class level, or another
  // option of the same choice (Thirsting Blade needs Pact of the Blade).
  const lvlNow = scope.classLevel ?? ctx.level; // the class's current level (classLevel is the level the choice came at)
  const picked = new Set(asArray(build.choices[key]));
  for (const o of options) {
    if (!o.prereq) continue;
    const need = [];
    if (o.prereq.level && lvlNow < o.prereq.level) need.push(`level ${o.prereq.level}`);
    if (o.prereq.option && !picked.has(o.prereq.option)) need.push(options.find(x => x.value === o.prereq.option)?.label ?? o.prereq.option);
    if (need.length) o.note = `Requires ${need.join(" and ")}`;
  }

  let value = asArray(build.choices[key]).filter(v => options.some(o => o.value === v));
  let fixed = false;
  const forced = g.fixed_by ? resolveRef(g.fixed_by, scope) : undefined;
  if (forced != null) { value = [forced]; fixed = true; }
  if (!value.length && g.default != null) value = [g.default];

  // A pick that mixes skills and tools (the Skilled feat) shows them as two groups.
  if (g.each?.type === "proficiency" && g.each.kind === "auto") for (const o of options) o.group = o.value in SKILLS ? "Skills" : "Tools";
  // Weapon Mastery picks: a weapon another class already masters is marked (taking it again does nothing).
  if (g.each?.type === "weapon_mastery") {
    const elsewhere = new Map(((ctx.prior ?? ctx.out).masteries ?? []).filter(m => m.key !== key).map(m => [m.weapon, m.source]));
    for (const o of options) if (elsewhere.has(o.value) && !value.includes(o.value)) { o.taken = true; o.note = `Already mastered (${elsewhere.get(o.value)})`; }
  }
  // Skill, tool and language picks: options the character already has from somewhere else are taken.
  // One picked here that another source also gives is a duplicate to swap for something else.
  const dupes = [];
  if (g.each?.type === "proficiency") {
    const kinds = g.each.kind === "auto" ? ["skill", "tool"] : [g.each.kind];
    const elsewhere = new Map();
    for (const k of kinds) for (const pr of (ctx.prior ?? ctx.out).proficiencies[k] ?? []) if (pr.key !== key && !elsewhere.has(pr.value)) elsewhere.set(pr.value, pr.source);
    for (const o of options) {
      const src = elsewhere.get(o.value);
      if (!src) continue;
      if (value.includes(o.value)) { o.note = `Also from ${src}. Pick another.`; dupes.push({ value: o.label, source: src }); }
      else { o.taken = true; o.note = `Already from ${src}`; }
    }
  }

  const d = makeDecision({
    key, kind: "choice", step: scope.step, source, level: classLevel, label: g.label ?? titleCase(g.id),
    choose, value, options, fixed, waiting, swap: g.swap, isNamed: !!g.options, isSpell: g.from?.pool === "spells",
    isFeat: g.from?.pool === "feats",
  });
  if (dupes.length) { d.dupes = dupes; d.complete = false; }
  into.push(d);
  scope.choices.set(g.id, value);
  if (g.from?.pool === "items") for (const v of value) ctx.out.sources.items.add(v); // so the sheet has their text

  if (g.options) {
    for (const v of value) {
      const opt = g.options.find(o => o.id === v);
      if (opt) walk(ctx, opt.grants, scope, d.children, classLevel);
    }
  }
  if (g.each) for (const v of value) applyEach(ctx, g.each, v, scope, d.children, source, key);
}

function applyEach(ctx, each, value, scope, into, source, choiceKey) {
  const { out } = ctx;
  switch (each.type) {
    case "spells": addSpell(ctx, value, each, scope, source); break;
    case "proficiency": {
      // kind "auto" lets one pick mix skills and tools (the Skilled feat).
      const kind = each.kind === "auto" ? (value in SKILLS ? "skill" : "tool") : each.kind;
      out.proficiencies[kind]?.push({ value, source, key: choiceKey }); // key: which pick gave it
      break;
    }
    case "expertise": out.expertise.push({ value, source }); break;
    case "weapon_mastery": out.masteries.push({ weapon: value, property: WEAPONS[value]?.mastery ?? null, source, key: choiceKey }); break;
    case "feat": applyFeat(ctx, value, Object.fromEntries(Object.entries(each.params ?? {}).map(([k, v]) => [k, resolveRef(v, scope)])), { ...scope, path: choiceKey }, into, source); break;
    case "stat": out.stats[each.stat] = value; break;
    default: break;
  }
}

function makeDecision(d) {
  const value = d.value;
  const complete = d.kind === "asi" ? false
    : d.fixed ? true
    : Array.isArray(value) && value.length === (d.choose ?? 1);
  return { children: [], complete, ...d };
}

const signedStr = n => (n >= 0 ? `+${n}` : `${n}`);
const prettyValue = v => (v in ABILITIES ? ABILITIES[v] : titleCase(v));

// ---------- formulas ----------
function evalFormula(f, ctx, scope) {
  if (typeof f === "number") return f;
  if (typeof f !== "string") return null;
  // Formulas read the class they belong to; anything outside a class uses the starting class.
  const cls = scope.cls ?? ctx.pack.classes?.[ctx.build.classes[0]?.id];
  const scores = ctx.scores;
  const lvl = scope.classLevel ?? ctx.level;
  const vars = {
    level: ctx.level, class_level: lvl, prof: profBonus(ctx.level),
    ...Object.fromEntries(ABILITY_KEYS.flatMap(a => [[a, scores[a] ?? 10], [`${a}_mod`, mod(scores[a] ?? 10)]])),
    spell_mod: cls?.spellcasting ? mod(scores[cls.spellcasting.ability] ?? 10) : 0,
  };
  const expr = f.replace(/table\.(\w+)/g, (_, c) => String(cls?.table?.[c]?.[lvl - 1] ?? 0))
    .replace(/[A-Za-z_]\w*/g, t => t in vars ? String(vars[t]) : (["min", "max", "floor", "ceil"].includes(t) ? `Math.${t}` : "0"));
  try { return Function(`"use strict"; return (${expr});`)(); } catch { return null; }
}

// "Text with {formula} parts". A part that is just `table.<column>` keeps its raw value, so dice
// columns like "1d10" come through as text.
function evalTemplate(t, ctx, scope) {
  if (t == null) return null;
  if (typeof t === "number") return t;
  const cls = scope.cls ?? ctx.pack.classes?.[ctx.build.classes[0]?.id];
  const lvl = scope.classLevel ?? ctx.level;
  return String(t).replace(/\{([^}]+)\}/g, (_, expr) => {
    const e = expr.trim();
    const m = e.match(/^table\.(\w+)$/);
    if (m) return String(cls?.table?.[m[1]]?.[lvl - 1] ?? "");
    const v = evalFormula(e, ctx, scope);
    return v == null ? "?" : String(v);
  });
}

// Scaling dice like { 1: 1d6, 5: 1d8 }: the entry for the highest level reached.
function diceAt(dice, level) {
  let out = null;
  for (const [k, v] of Object.entries(dice).sort(([a], [b]) => Number(a) - Number(b))) if (level >= Number(k)) out = v;
  return out;
}

// ---------- ability scores ----------
export function baseScores(build) {
  const s = build.abilities?.scores ?? {};
  return Object.fromEntries(ABILITY_KEYS.map(a => [a, Number.isFinite(s[a]) ? s[a] : null]));
}

export function abilityProblems(build) {
  const { method } = build.abilities ?? {};
  const s = baseScores(build);
  const vals = ABILITY_KEYS.map(a => s[a]);
  if (vals.some(v => v == null)) return ["Assign all six ability scores."];
  if (method === "standard") {
    const sorted = [...vals].sort((a, b) => b - a).join();
    if (sorted !== [...STANDARD_ARRAY].join()) return ["Use each standard array value (15, 14, 13, 12, 10, 8) exactly once."];
  }
  if (method === "pointbuy") {
    if (vals.some(v => v < 8 || v > 15)) return ["Point buy scores must be between 8 and 15."];
    const spent = vals.reduce((n, v) => n + POINT_BUY.cost[v], 0);
    if (spent > POINT_BUY.budget) return [`Point buy is over budget: ${spent} of ${POINT_BUY.budget} points.`];
  }
  if (method === "manual" && vals.some(v => v < 3 || v > 18)) return ["Rolled scores are normally between 3 and 18."];
  return [];
}

// ---------- warnings ----------
function flatten(decisions) {
  return decisions.flatMap(d => [d, ...flatten(d.children ?? [])]);
}
export function allDecisions(res) {
  return Object.values(res.decisions).flatMap(flatten);
}

function computeWarnings(ctx) {
  const { build, pack, out } = ctx;
  const w = out.warnings;
  if (!build.classes.length) w.push({ step: "class", text: "Choose a class." });
  if (!build.background) w.push({ step: "background", text: "Choose a background." });
  if (!build.species) w.push({ step: "species", text: "Choose a species." });

  for (const d of allDecisions(out)) {
    if (d.complete) continue;
    if (d.dupes?.length) w.push({ step: d.step, text: `${d.label}: you already have ${d.dupes.map(x => `${x.value} (from ${x.source})`).join(" and ")}. Pick another.` });
    else if (d.kind === "asi") w.push({ step: d.step, text: `${d.label}: not assigned yet.` });
    else if (d.waiting) w.push({ step: d.step, text: `${d.label}: ${d.waiting}` });
    else if (d.options.length < d.choose) w.push({ step: d.step, text: `${d.label}: this pack only has ${d.options.length} option${d.options.length === 1 ? "" : "s"}, but you need ${d.choose}.` });
    else w.push({ step: d.step, text: `${d.label}: ${d.value.length} of ${d.choose} chosen.` });
  }

  for (const p of abilityProblems(build)) w.push({ step: "abilities", text: p });

  // Duplicate skill proficiencies (2024 rules: pick a different one instead).
  const seen = new Map();
  for (const s of out.proficiencies.skill) {
    if (seen.has(s.value)) w.push({ step: "class", text: `You get ${s.value} from both ${seen.get(s.value)} and ${s.source}. Pick a different skill for one of them.` });
    else seen.set(s.value, s.source);
  }
  const langs = asArray(build.choices["core/languages"]);
  if (new Set(langs).size !== langs.length) w.push({ step: "details", text: "You picked the same language twice." });

  for (const f of out.feats) {
    const problem = prereqProblem(ctx, f.prereq);
    if (problem) w.push({ step: "class", text: `${f.name}: ${problem.toLowerCase()}.` });
  }
  const scores = finalScores(build, out);
  for (const a of ABILITY_KEYS) if (scores[a] > 20) w.push({ step: "abilities", text: `${ABILITIES[a]} is ${scores[a]}, above the usual maximum of 20.` });

  for (const m of out.missing) {
    const [kind, id] = m.split(":");
    w.push({ step: "review", text: `${titleCase(kind.replace(/s$/, ""))} "${titleCase(id)}" isn't in this content pack yet, so it won't show details.`, info: true });
  }
  for (const c of build.classes) if (!pack.classes?.[c.id]) w.push({ step: "class", text: `${titleCase(c.id)} isn't in this content pack anymore.` });

  // Multiclassing: every class needs its prerequisite, including the starting class.
  const ids = build.classes.map(c => c.id);
  if (new Set(ids).size !== ids.length) w.push({ step: "class", text: "The same class is listed twice. Combine those levels into one entry." });
  if (build.classes.length > 1) {
    for (const c of build.classes) {
      const cls = pack.classes?.[c.id];
      const problem = cls && multiclassProblem(cls, scores);
      if (problem) w.push({ step: "class", text: `Multiclassing with ${cls.name} needs ${problem}.` });
    }
  }
  if (build.level > 20) w.push({ step: "class", text: `Your class levels add up to ${build.level}, above the maximum of 20.` });
  for (const n of out.notes) w.push({ step: "review", text: n.text, info: true });
}

export function finalScores(build, res) {
  const base = baseScores(build);
  const out = Object.fromEntries(ABILITY_KEYS.map(a => [a, base[a] ?? 10]));
  for (const d of res.asi) {
    if (!d.value) continue;
    for (const [a, n] of Object.entries(asiIncrements(d.asi, d.value))) out[a] = Math.min(out[a] + n, Math.max(d.asi.cap ?? 20, out[a]));
  }
  // Items: increases first, then "becomes N" scores, which only ever raise a score.
  for (const m of res.abilityMods ?? []) if (m.add && out[m.ability] != null) out[m.ability] = Math.min(out[m.ability] + m.add, Math.max(m.max ?? 30, out[m.ability]));
  for (const m of res.abilityMods ?? []) if (m.set && out[m.ability] != null) out[m.ability] = Math.max(out[m.ability], m.set);
  return out;
}

// ---------- the computed character ----------
// Weapon Mastery as the sheet shows it: one row per weapon kind, with Topple's save DC worked out
// from the ability that weapon attacks with (Finesse: the better of Str and Dex; ranged: Dex).
function masteryList(list, mods, pb) {
  const seen = new Map();
  for (const m of list) if (!seen.has(m.weapon)) seen.set(m.weapon, { ...m, sources: [m.source] }); else seen.get(m.weapon).sources.push(m.source);
  return [...seen.values()].sort((a, b) => a.weapon.localeCompare(b.weapon)).map(m => {
    const w = WEAPONS[m.weapon];
    const ab = !w ? "str" : w.finesse ? (mods.dex > mods.str ? "dex" : "str") : w.range === "ranged" ? "dex" : "str";
    return { weapon: m.weapon, property: m.property, sources: m.sources, ability: ab, dc: m.property === "Topple" ? 8 + mods[ab] + pb : null };
  });
}

export function summarize(build, pack, res = resolve(build, pack)) {
  build = normalizeBuild(build);
  const level = Math.min(20, build.level || 1);
  const classes = build.classes.map(c => ({ ...c, entry: pack.classes?.[c.id] })).filter(c => c.entry);
  const cls = classes[0]?.entry;
  const scores = finalScores(build, res);
  const mods = Object.fromEntries(ABILITY_KEYS.map(a => [a, mod(scores[a])]));
  const pb = profBonus(level);
  const skillProf = new Set(res.proficiencies.skill.map(s => s.value));
  const expert = new Set(res.expertise.map(e => e.value));
  const bonusFor = name => (res.bonuses ?? []).filter(b => b.checks.includes(name)).reduce((n, b) => n + (b.value ?? 0), 0);
  // Flat bonuses from `bonus` grants (magic items mostly).
  const bonusList = res.bonusList ?? [];
  const sumBonus = pred => bonusList.filter(pred).reduce((n, b) => n + (b.value ?? 0), 0);
  // `unskilled`: only skill checks the character isn't proficient in (Jack of All Trades).
  const checkFits = (b, ability, skill) => b.to === "checks" && (!b.abilities || b.abilities.includes(ability)) && (!b.skills || (skill && b.skills.includes(skill)))
    && (!b.unskilled || (skill && !skillProf.has(skill)));
  const checkBonus = (ability, skill) => sumBonus(b => checkFits(b, ability, skill));
  // Dice bonuses as text to add after a number: ["+1d4"], ["-1d4"].
  const diceFor = pred => bonusList.filter(b => b.dice && pred(b)).map(b => (/^[+-]/.test(b.dice) ? b.dice : `+${b.dice}`).replace(/^-/, "−"));
  const attackDice = diceFor(b => b.to === "attack_rolls");

  const skills = Object.entries(SKILLS).map(([name, ab]) => {
    const prof = skillProf.has(name), exp = expert.has(name);
    const bonus = mods[ab] + (exp ? pb * 2 : prof ? pb : 0) + bonusFor(name) + checkBonus(ab, name);
    return { name, ability: ab, prof, expertise: exp, bonus, dice: diceFor(b => checkFits(b, ab, name)) };
  });
  const saveProf = new Set(res.proficiencies.save.map(s => s.value));
  const saveFits = a => b => b.to === "saves" && (!b.abilities || b.abilities.includes(a));
  const saves = ABILITY_KEYS.map(a => ({ ability: a, prof: saveProf.has(a), bonus: mods[a] + (saveProf.has(a) ? pb : 0) + sumBonus(saveFits(a)), dice: diceFor(saveFits(a)) }));

  // Hit points: the starting class's die in full at level 1, then the fixed average of each
  // class's own die for every other level (including the first level of an added class).
  const perLevel = hd => Math.max(1, Math.floor(hd / 2) + 1 + mods.con);
  const hpBonus = (res.stats.hp_per_level ?? 0) * level; // Tough, Dwarven Toughness
  let hp = null;
  if (cls) {
    const hd0 = cls.hit_die ?? 8;
    hp = Math.max(1, hd0 + mods.con) + hpBonus;
    classes.forEach((c, i) => { hp += perLevel(c.entry.hit_die ?? 8) * (c.level - (i === 0 ? 1 : 0)); });
    hp += sumBonus(b => b.to === "hp_max");
  }
  const hitDice = [];
  for (const c of classes) {
    const die = c.entry.hit_die ?? 8;
    const row = hitDice.find(h => h.die === die);
    if (row) row.count += c.level; else hitDice.push({ die, count: c.level });
  }
  hitDice.sort((a, b) => b.die - a.die);

  const spellDcBonus = sumBonus(b => b.to === "spell_dc"), spellAtkBonus = sumBonus(b => b.to === "spell_attack");
  // Spellcasting: one combined slot table across classes, Pact Magic kept separate.
  const casters = classes.filter(c => c.entry.spellcasting && c.entry.spellcasting.progression !== "none")
    .map(c => ({ id: c.id, name: c.entry.name, level: c.level, ...c.entry.spellcasting }));
  const spellcasting = casters.length ? (() => {
    const first = casters[0];
    const pact = casters.find(c => c.progression === "pact");
    return {
      ability: first.ability, dc: 8 + pb + mods[first.ability] + spellDcBonus, attack: pb + mods[first.ability] + spellAtkBonus, attackDice,
      slots: multiclassSlots(casters),
      pact: pact ? pactSlots(pact.level) : null,
      classes: casters.map(c => ({ id: c.id, name: c.name, ability: c.ability, dc: 8 + pb + mods[c.ability] + spellDcBonus, attack: pb + mods[c.ability] + spellAtkBonus })),
    };
  })() : null;

  const resources = Object.values(res.resources).map(r => ({
    id: r.id, name: r.name, recharge: r.recharge, short_rest_regain: r.short_rest_regain ?? null, source: r.source,
    max: r.max,
  }));

  // Only the starting class gives starting equipment.
  const gold = ["class", "background"].reduce((n, k) => {
    const entry = k === "class" ? cls : pack.backgrounds?.[build.background];
    const opt = (entry?.starting_equipment ?? []).find(o => o.label === build.equipment?.[k]);
    return n + (opt?.gold ?? 0);
  }, 0);

  const spells = res.spells.map(s => ({
    ...s,
    dc: s.fixed_dc ?? (s.cast_ability ? 8 + pb + mods[s.cast_ability] + spellDcBonus : null),
    attack: s.fixed_attack ?? (s.cast_ability ? pb + mods[s.cast_ability] + spellAtkBonus : null),
  }));

  // Extra damage dice on weapon hits from effects (Divine Favor: "1d4 Radiant").
  const diceText = b => `${b.dice.replace(/^\+/, "").replace(/^-/, "−")}${b.damage_type ? ` ${b.damage_type}` : ""}${b.note ? ` (${b.note})` : ""}`;
  const damageDice = bonusList.filter(b => b.to === "damage" && b.dice).map(diceText);
  const unarmedDice = bonusList.filter(b => b.to === "damage" && b.dice && b.unarmed).map(diceText);
  // Damage bonuses whose state is on (Rage while Raging), for attacks with a matching ability.
  const liveDamage = ab => res.damageBonuses.filter(d => !d.while && (!d.abilities || d.abilities.includes(ab)));
  // Weapons from magic items: attack and damage worked out like any weapon, plus the item's bonus.
  const weaponAttacks = (res.weapons ?? []).map(w => {
    let ab = w.ability === "finesse" ? (mods.dex > mods.str ? "dex" : "str") : (ABILITY_KEYS.includes(w.ability) ? w.ability : "str");
    if (res.magicWeaponAbility && mods[res.magicWeaponAbility] > mods[ab]) ab = res.magicWeaponAbility; // weapons here are all magic items
    const plus = w.bonus ?? 0;
    const dmgMod = mods[ab] + plus + sumBonus(b => b.to === "damage") + liveDamage(ab).reduce((n, d) => n + (d.value ?? 0), 0);
    return {
      name: w.name, source: w.source, ability: ab, properties: w.properties ?? null,
      attack: (w.proficient === false || (w.base && !weaponProficient(w.base, res.proficiencies.weapon.map(x => x.value))) ? 0 : pb) + mods[ab] + plus + sumBonus(b => b.to === "attack"),
      attackDice: [...attackDice, ...diceFor(b => b.to === "attack")],
      damage: [`${w.damage ?? "1"}${dmgMod ? signedStr(dmgMod) : ""} ${w.damage_type ?? ""}`.trim(), w.extra, ...damageDice].filter(Boolean).join(" + "),
    };
  });

  // Armor Class: every way this character can calculate it. The sheet picks one (best by default),
  // filtered by its armor and shield toggles. "No armor" (10 + Dex) is always available.
  const acOptions = [{ name: "No armor", value: 10 + mods.dex, armor: "none", shield: true, source: "Core rules" },
    ...res.acFormulas.map(a => ({ ...a, value: a.base + a.add.reduce((n, ab) => n + mods[ab], 0) }))];
  const acMin = (res.acMin ?? []).sort((a, b) => b.value - a.value)[0] ?? null;

  // Advantages: marked on saves and skills, plus a list for the conditional ones.
  const advFor = (on, ability, skill) => res.advantages.filter(a => a.on === on
    && (!a.abilities || a.abilities.includes(ability)) && (!a.skills || (skill && a.skills.includes(skill))));
  const advNote = a => (a.vs ? `against ${a.vs}` : a.while ? `while ${a.while}` : null);
  for (const sv of saves) sv.advantage = advFor("save", sv.ability).map(a => ({ source: a.source, note: advNote(a) }));
  for (const sk of skills) sk.advantage = advFor("check", sk.ability, sk.name).map(a => ({ source: a.source, note: advNote(a) }));

  // Unarmed Strike: everyone has one (1 + Str). Features like Martial Arts swap the die and ability.
  const unarmedSources = res.unarmed.length ? res.unarmed : [{ source: "Core rules", die: null, abilities: ["str"] }];
  const best = unarmedSources.map(u => {
    const ab = u.abilities.reduce((x, y) => (mods[y] > mods[x] ? y : x), u.abilities[0]);
    return { ...u, ability: ab, mod: mods[ab] };
  }).sort((a, b) => b.mod - a.mod || (b.die ? 1 : 0) - (a.die ? 1 : 0))[0];
  const dmgBonuses = res.damageBonuses.filter(d => !d.abilities || d.abilities.includes(best.ability));
  const unarmedMod = best.mod + liveDamage(best.ability).reduce((n, d) => n + (d.value ?? 0), 0); // Rage while Raging
  const unarmed = {
    name: "Unarmed Strike", attack: pb + best.mod, attackDice, ability: best.ability,
    damage: best.die ? `${best.die}${unarmedMod ? signedStr(unarmedMod) : ""}` : String(Math.max(1, 1 + unarmedMod)),
    type: "Bludgeoning", extraDice: unarmedDice, source: best.source,
    notes: [...dmgBonuses.filter(d => d.while).map(d => `${signedStr(d.value)} while ${d.while} (${d.source})`),
      ...dmgBonuses.filter(d => !d.while).map(d => `includes ${signedStr(d.value)} from ${d.source}`)],
  };

  return {
    initiativeAdvantage: res.advantages.filter(a => a.on === "initiative").map(a => ({ source: a.source, note: a.vs ? `against ${a.vs}` : a.while ? `while ${a.while}` : null })),
    masteries: masteryList(res.masteries ?? [], mods, pb),
    toggles: res.toggles ?? [], acOptions, acMin, unarmed, conditionalStats: res.conditionalStats, resistances: res.resistances, advantages: res.advantages,
    acBonuses: bonusList.filter(b => b.to === "ac"), armorItems: res.armorItems ?? [], weaponAttacks, bonusList, abilityMods: res.abilityMods ?? [],
    level, scores, mods, pb, skills, saves, hp, hitDie: cls?.hit_die ?? 8, hitDice,
    classes: classes.map(c => ({ id: c.id, name: c.entry.name, level: c.level, subclass: c.subclass, subclassName: pack.subclasses?.[c.subclass]?.name ?? null })),
    ac: Math.max(...acOptions.filter(o => o.armor === "none").map(o => o.value)),
    initiative: mods.dex + (res.initiativeBonus ?? 0) + sumBonus(b => b.to === "initiative") + checkBonus("dex", null),
    initiativeDice: diceFor(b => b.to === "initiative" || checkFits(b, "dex", null)),
    attuneMax: res.stats.attune_max ?? 3,
    speed: Math.floor((res.stats.speed ?? 30) * (res.statMult?.speed ?? 1)), speedMult: res.statMult?.speed ?? 1, darkvision: res.stats.darkvision ?? 0, size: res.stats.size, creatureType: res.stats.creature_type,
    passivePerception: 10 + skills.find(s => s.name === "Perception").bonus,
    proficiencies: res.proficiencies, features: res.features, feats: res.feats, resources, spells, spellcasting, gold,
    itemPlans: res.itemPlans ?? null, steadyConcentration: [...(res.steadyConcentration ?? [])],
  };
}
