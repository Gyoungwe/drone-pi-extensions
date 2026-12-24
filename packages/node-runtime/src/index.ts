export {
	CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE,
	CONTROL_CHAR_OR_LINE_SEP_RE,
	CONTROL_CHAR_RE,
	type HasControlCharOptions,
	hasControlChar,
	isDisallowedControlOrInvisible,
	stripControlAndInvisible,
} from "./text-safety.js";
