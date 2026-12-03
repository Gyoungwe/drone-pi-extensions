import { ZOTERO_ITEM_TYPES } from "./core/zotero-write.js";

/** JSON schemas of the two Zotero write tools. */

export const ZOTERO_SAVE_PARAMETERS = {
	type: "object",
	required: ["doi", "title"],
	properties: {
		doi: { type: "string", description: "Exact DOI, e.g. 10.1038/s41586-020-2649-2" },
		title: { type: "string" },
		item_type: {
			type: "string",
			enum: [...ZOTERO_ITEM_TYPES],
			description: "Zotero item type; default journalArticle.",
		},
		creators: {
			type: "array",
			description: "Authors in order. Use last_name/first_name, or name for organisations.",
			items: {
				type: "object",
				properties: {
					last_name: { type: "string" },
					first_name: { type: "string" },
					name: { type: "string" },
					creator_type: { type: "string", description: "author (default), editor, contributor" },
				},
			},
		},
		date: { type: "string" },
		publication: { type: "string", description: "Journal, proceedings, book or repository title." },
		volume: { type: "string" },
		issue: { type: "string" },
		pages: { type: "string" },
		url: { type: "string" },
		abstract: { type: "string" },
		tags: { type: "array", items: { type: "string" } },
		attachment_url: {
			type: "string",
			description:
				"Optional http(s) URL of an open-access PDF whose license allows saving; Zotero desktop downloads it.",
		},
		attachment_title: { type: "string" },
		target: {
			type: "string",
			description:
				'"L<libraryID>" or "C<collectionID>" as reported by Zotero desktop. Default: the library/collection currently selected in Zotero.',
		},
	},
};

export const ZOTERO_UPDATE_PARAMETERS = {
	type: "object",
	properties: {
		zotero_key: { type: "string", description: "8-character key of the existing item (preferred)." },
		doi: {
			type: "string",
			description: "Exact DOI when the key is unknown; must match exactly one item.",
		},
		collection_key: {
			type: "string",
			description: "8-character key of the collection to add the item to.",
		},
		collection_name: {
			type: "string",
			description: "Exact collection name, used when the key is unknown.",
		},
		attachment_url: {
			type: "string",
			description: "http(s) URL of an open-access PDF to attach as a link.",
		},
		attachment_title: { type: "string" },
		local_file: {
			type: "string",
			description: "Path (inside the project) of a PDF to upload as a stored attachment.",
		},
	},
};
