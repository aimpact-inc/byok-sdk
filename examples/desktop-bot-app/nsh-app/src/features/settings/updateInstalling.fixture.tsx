import { installUpdate, updater } from "../../store.ts";
import "../../../App.tsx";

/** Test entry: the app while an update installs that never ends. */
Object.assign(updater, { install: () => new Promise<void>(() => {}) });
void installUpdate();
