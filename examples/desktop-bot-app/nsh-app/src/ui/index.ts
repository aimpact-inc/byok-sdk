// The app supplies its own registered fonts, print palette and sign-in QR view.
import { setControlDefaults } from "nsh-design";
import { SERIF } from "./fonts.ts";

setControlDefaults({ titleFont: SERIF, cardRadius: "xl", progressColor: "progress" });

export * from "nsh-design";
export * from "./fonts.ts";
export * from "./paper.ts";
export * from "./qr-code.tsx";
