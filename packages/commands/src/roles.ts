// What a unit carries, and so what it is for.
//
// A role is derived from the loadout, never stored: a copter with a camera is a surveyor,
// and the moment someone fits a gripper it is a courier too. Storing the role separately
// would let it disagree with the hardware. See the roles-and-tasks spec for the catalogue
// the design is meant to grow into; only what is built is listed here.

/** Equipment a unit can carry. */
export const LOADOUT_ITEMS = ["camera", "thermal", "lidar", "gripper", "winch", "sprayer", "relay"] as const;
export type LoadoutItem = (typeof LOADOUT_ITEMS)[number];

const ITEMS = new Set<string>(LOADOUT_ITEMS);
export const isLoadoutItem = (s: string): s is LoadoutItem => ITEMS.has(s);

/** Abilities beyond the nine verbs, and the equipment that unlocks each — any one of them. */
export const ABILITY_NEEDS = {
  survey: ["camera", "thermal", "lidar"],
} as const satisfies Record<string, readonly LoadoutItem[]>;
export type Ability = keyof typeof ABILITY_NEEDS;

/** Roles, by the ability that makes one. */
export const ROLE_FOR_ABILITY: Record<Ability, string> = { survey: "surveyor" };

export function canDo(ability: Ability, loadout: readonly string[]): boolean {
  return ABILITY_NEEDS[ability].some((item) => loadout.includes(item));
}

/** The roles a loadout makes a unit — empty for a bare airframe. */
export function rolesOf(loadout: readonly string[]): string[] {
  return (Object.keys(ABILITY_NEEDS) as Ability[]).filter((a) => canDo(a, loadout)).map((a) => ROLE_FOR_ABILITY[a]);
}
