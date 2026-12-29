import type { PREFERENCE_DEFINITIONS } from "./prefs.constants";

type Definitions = typeof PREFERENCE_DEFINITIONS;

/** The value of every Preference, typed by its entry in `PREFERENCE_DEFINITIONS`. */
export type Preferences = { [K in keyof Definitions]: Definitions[K]["default"] };

export type Appearance = Preferences["appearance"];

/** File-list row spacing; "comfortable" trades density for breathing room. */
export type RowDensity = Preferences["rowDensity"];

/** Bottom corner of the workspace the floating transfer panel sits in. */
export type TransferPanelSide = Preferences["transferPanelSide"];

/** Unit used to display transfer speeds and the speed limit. */
export type SpeedUnit = Preferences["speedUnit"];

/** How much Agent access allows: see GLOSSARY.md, "Access level". */
export type AgentAccessLevel = Preferences["agentAccessLevel"];
