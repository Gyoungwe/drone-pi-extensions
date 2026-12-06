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

export type { Static, TSchema };

type Opts = Readonly<Record<string, unknown>>;

export const Type = {
	String: (opts?: Opts): TString => ({ type: "string", ...opts }) as TString,
	Number: (opts?: Opts): TNumber => ({ type: "number", ...opts }) as TNumber,
	Integer: (opts?: Opts): TInteger => ({ type: "integer", ...opts }) as TInteger,
	Boolean: (opts?: Opts): TBoolean => ({ type: "boolean", ...opts }) as TBoolean,
	Null: (opts?: Opts): TNull => ({ type: "null", ...opts }) as TNull,
	Unknown: (opts?: Opts): TUnknown => ({ "~kind": "Unknown", ...opts }) as TUnknown,
	Literal: <T extends string | number | boolean>(value: T, opts?: Opts): TLiteral<T> =>
		({ const: value, ...opts }) as TLiteral<T>,
	Optional: <S extends TSchema>(schema: S): TOptional<S> => ({ ...schema, "~optional": true as const }),
	Array: <S extends TSchema>(items: S, opts?: Opts): TArray<S> =>
		({ type: "array", items, ...opts }) as TArray<S>,
	Union: <S extends TSchema[]>(schemas: [...S], opts?: Opts): TUnion<S> =>
		({ anyOf: schemas, ...opts }) as TUnion<S>,
	Record: <V extends TSchema>(_key: TString, value: V, opts?: Opts): TRecord<"^.*$", V> =>
		({
			"~kind": "Record",
			type: "object",
			patternProperties: { "^.*$": value },
			additionalProperties: value,
			...opts,
		}) as TRecord<"^.*$", V>,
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

function checkPrimitive(schema: Record<string, unknown>, value: unknown): boolean {
	if ("const" in schema) return value === schema.const;
	if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
	const kind = schema.type;
	if (kind === "null") return value === null;
	if (kind === "boolean") return typeof value === "boolean";
	if (kind === "string") {
		if (typeof value !== "string") return false;
		if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
		return typeof schema.pattern !== "string" || new RegExp(schema.pattern, "u").test(value);
	}
	if (kind === "number" || kind === "integer") {
		if (typeof value !== "number" || !Number.isFinite(value)) return false;
		if (kind === "integer" && !Number.isInteger(value)) return false;
		if (typeof schema.minimum === "number" && value < schema.minimum) return false;
		return typeof schema.maximum !== "number" || value <= schema.maximum;
	}
	return true;
}

function checkObject(schema: Record<string, unknown>, value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const props = (schema.properties ?? {}) as Record<string, TSchema>;
	const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
	if (required.some((k) => !(k in record) || record[k] === undefined)) return false;
	const extra = schema.additionalProperties;
	for (const [key, entry] of Object.entries(record)) {
		if (key in props) {
			if ((entry !== undefined || required.includes(key)) && !Check(props[key], entry)) return false;
		} else if (extra === false || (extra && typeof extra === "object" && !Check(extra as TSchema, entry))) {
			return false;
		}
	}
	return true;
}

export function Check<S extends TSchema>(schema: S, value: unknown): value is Static<S> {
	const node = schema as Record<string, unknown>;
	if (Array.isArray(node.anyOf)) return node.anyOf.some((branch) => Check(branch as TSchema, value));
	if (node.type === "array") {
		if (!Array.isArray(value)) return false;
		if (typeof node.minItems === "number" && value.length < node.minItems) return false;
		if (typeof node.maxItems === "number" && value.length > node.maxItems) return false;
		if (node.uniqueItems === true && new Set(value.map((v) => JSON.stringify(v))).size !== value.length)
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
