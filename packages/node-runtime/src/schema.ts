import type {
	Static,
	TArray,
	TBoolean,
	TInteger,
	TLiteral,
	TNull,
	TNumber,
	TObject,
	TOptional,
	TProperties,
	TRecord,
	TSchema,
	TString,
	TUnion,
	TUnknown,
} from "typebox";
import { canonicalJson } from "./digest.js";

export type { Static, TSchema };

type Opts = Readonly<Record<string, unknown>>;
const asSchema = <T>(schema: object): T => schema as T;

export const Type = {
	String: (opts?: Opts): TString => ({ type: "string", ...opts }) as TString,
	Number: (opts?: Opts): TNumber => ({ type: "number", ...opts }) as TNumber,
	Integer: (opts?: Opts): TInteger => ({ type: "integer", ...opts }) as TInteger,
	Boolean: (opts?: Opts): TBoolean => ({ type: "boolean", ...opts }) as TBoolean,
	Null: (opts?: Opts): TNull => ({ type: "null", ...opts }) as TNull,
	Unknown: (opts?: Opts): TUnknown => asSchema<TUnknown>({ ...opts }),
	Literal: <T extends string | number | boolean>(value: T, opts?: Opts): TLiteral<T> =>
		({ type: typeof value, const: value, ...opts }) as TLiteral<T>,
	Optional: <S extends TSchema>(schema: S): TOptional<S> => ({ ...schema, "~optional": true as const }),
	Array: <S extends TSchema>(items: S, opts?: Opts): TArray<S> =>
		({ type: "array", items, ...opts }) as TArray<S>,
	Union: <S extends TSchema[]>(schemas: [...S], opts?: Opts): TUnion<S> =>
		({ anyOf: schemas, ...opts }) as TUnion<S>,
	Record: <V extends TSchema>(key: TString, value: V, opts?: Opts): TRecord<"^.*$", V> => {
		const rawPattern = (key as { pattern?: unknown }).pattern;
		const pattern = typeof rawPattern === "string" ? rawPattern : "^.*$";
		return asSchema<TRecord<"^.*$", V>>({
			type: "object",
			patternProperties: { [pattern]: value },
			...opts,
		});
	},
	Object: <P extends TProperties>(properties: P, opts?: Opts): TObject<P> => {
		const required: string[] = [];
		const cleanProps: Record<string, TSchema> = {};
		for (const [k, v] of Object.entries(properties)) {
			if (!("~optional" in v)) required.push(k);
			const { "~optional": _opt, ...rest } = v as Record<string, unknown>;
			cleanProps[k] = rest as TSchema;
		}
		return {
			type: "object",
			properties: cleanProps,
			...(required.length ? { required } : {}),
			...opts,
		} as TObject<P>;
	},
} as const;

const strLen = (value: string): number => [...value].length;

function checkPrimitive(schema: Record<string, unknown>, value: unknown): boolean {
	if ("const" in schema) return value === schema.const;
	if (Array.isArray(schema.enum)) {
		const hit = schema.enum.some(
			(entry) =>
				entry === value ||
				(typeof entry === "object" && entry !== null && typeof value === "object" && value !== null
					? canonicalJson(entry) === canonicalJson(value)
					: false),
		);
		if (!hit) return false;
	}
	const kind = schema.type;
	if (kind === "null") return value === null;
	if (kind === "boolean") return typeof value === "boolean";
	if (kind === "string") {
		if (typeof value !== "string") return false;
		if (typeof schema.minLength === "number" && strLen(value) < schema.minLength) return false;
		if (typeof schema.maxLength === "number" && strLen(value) > schema.maxLength) return false;
		return typeof schema.pattern !== "string" || new RegExp(schema.pattern).test(value);
	}
	if (kind === "number" || kind === "integer") {
		if (typeof value !== "number" || !Number.isFinite(value)) return false;
		if (kind === "integer" && !Number.isInteger(value)) return false;
		if (typeof schema.minimum === "number" && value < schema.minimum) return false;
		if (typeof schema.maximum === "number" && value > schema.maximum) return false;
		if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
		if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
		if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
			const ratio = value / schema.multipleOf;
			if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return false;
		}
	}
	return true;
}

function checkObject(schema: Record<string, unknown>, value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const entries = Object.entries(record);
	if (typeof schema.minProperties === "number" && entries.length < schema.minProperties) return false;
	if (typeof schema.maxProperties === "number" && entries.length > schema.maxProperties) return false;
	const props = (schema.properties ?? {}) as Record<string, TSchema>;
	const patternProps =
		schema.patternProperties && typeof schema.patternProperties === "object"
			? Object.entries(schema.patternProperties as Record<string, TSchema>).map(
					([pat, sub]) => [new RegExp(pat), sub] as const,
				)
			: [];
	const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
	if (required.some((k) => !Object.hasOwn(record, k) || record[k] === undefined)) return false;
	const extra = schema.additionalProperties;
	for (const [key, entry] of entries) {
		let matched = false;
		if (Object.hasOwn(props, key)) {
			matched = true;
			if ((entry !== undefined || required.includes(key)) && !Check(props[key] as TSchema, entry))
				return false;
		}
		for (const [re, sub] of patternProps) {
			if (re.test(key)) {
				matched = true;
				if (!Check(sub, entry)) return false;
			}
		}
		if (
			!matched &&
			(extra === false || (extra && typeof extra === "object" && !Check(extra as TSchema, entry)))
		)
			return false;
	}
	return true;
}

export function Check<S extends TSchema>(schema: S, value: unknown): value is Static<S> {
	const node = schema as Record<string, unknown>;
	if (Array.isArray(node.allOf) && !node.allOf.every((b) => Check(b as TSchema, value))) return false;
	if (Array.isArray(node.anyOf) && !node.anyOf.some((b) => Check(b as TSchema, value))) return false;
	if (Array.isArray(node.oneOf) && node.oneOf.filter((b) => Check(b as TSchema, value)).length !== 1)
		return false;
	if (node.not && typeof node.not === "object" && Check(node.not as TSchema, value)) return false;
	if (node.type === "array") {
		if (!Array.isArray(value)) return false;
		if (typeof node.minItems === "number" && value.length < node.minItems) return false;
		if (typeof node.maxItems === "number" && value.length > node.maxItems) return false;
		if (node.uniqueItems === true && new Set(value.map((v) => canonicalJson(v))).size !== value.length)
			return false;
		const items = node.items as TSchema | undefined;
		return !items || value.every((item) => Check(items, item));
	}
	return node.type === "object" ? checkObject(node, value) : checkPrimitive(node, value);
}

export function Parse<S extends TSchema>(schema: S, value: unknown): Static<S> {
	if (!Check(schema, value)) throw new Error("Schema validation failed");
	return value;
}
