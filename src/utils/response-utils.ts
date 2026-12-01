import {
  Code,
  ProductKnowledgeBase,
  ScribeAIResponse,
  ScribeDeseriliazedValue,
  ScribeHydratedAndRawField,
  ScribeMeta,
  ScribeModel,
  ScribeQuestionnaire,
} from "@/types";
import { getHydratedFields } from "./field-utils";
import STRUCTURES from "./structures";
import isEqual from "lodash.isequal";
import { API } from "./api";
import Fuse from "fuse.js";
import dayjs from "dayjs";
import { resolveValueSetResponse, UCUM_VALUESET_SLUG } from "./valueset-cache";

// Recovers the display strings the model actually searched for from a
// value-set tool response (Tier 1 raw display string or Tier 2/3
// `{display_names: string[]}`). Used to surface useful
// `"<term>" not found under <Field>` messages in the Review modal
// instead of a raw value-set slug.
const collectSearchedTerms = (raw: unknown): string[] => {
  const collect = (item: unknown): string[] => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object") {
      const dn = (item as { display_names?: unknown }).display_names;
      if (Array.isArray(dn)) {
        return dn.filter((d): d is string => typeof d === "string");
      }
    }
    return [];
  };
  const items = Array.isArray(raw) ? raw : [raw];
  return Array.from(new Set(items.flatMap(collect))).filter(Boolean);
};

const formatSearchedDisplay = (terms: string[]) =>
  terms.length ? `"${terms.join('", "')}"` : "Value";

export const cleanAIResponse = async (
  aiResponse: ScribeAIResponse,
  questionnaire: ScribeQuestionnaire[],
  meta: ScribeMeta,
) => {
  const processAiResponse = {
    successful: {} as Record<
      string,
      { value: ScribeDeseriliazedValue; note: string | null }
    >,
    failed: {} as Record<string, string[]>,
  };
  const hfields = getHydratedFields(questionnaire, false);
  // run type validations
  const changedData = (
    await Promise.all(
      Object.entries(aiResponse).map(async ([k, v]) => {
        // Recursively find a field by id in nested hydrated fields
        const findFieldById = (
          fieldsArr: any[],
          id: string,
        ): ScribeHydratedAndRawField | undefined => {
          for (const field of fieldsArr) {
            if ("id" in field && field.id === id) return field;
            if ("fields" in field && Array.isArray(field.fields)) {
              const found = findFieldById(field.fields, id);
              if (found) return found;
            }
          }
          return undefined;
        };
        const field = findFieldById(hfields, k);
        if (!field) return null;

        const structure = field.structuredType
          ? STRUCTURES[field.structuredType as keyof typeof STRUCTURES]
          : null;

        if (v === null || v === undefined) {
          return null;
        }
        let deserializedValue: ScribeDeseriliazedValue = null;
        let note: string | null = null;

        if ("value" in v) {
          deserializedValue = v.value;
          note = v.note;
          if (
            field.question.type === "dateTime" &&
            deserializedValue !== null
          ) {
            const values = Array.isArray(deserializedValue)
              ? deserializedValue
              : [deserializedValue];
            if (
              !values.every(
                (value) =>
                  typeof value === "string" &&
                  Number.isFinite(new Date(value).getTime()),
              )
            ) {
              processAiResponse.failed[k] = ["Invalid date/time value"];
              return null;
            }
          }
          processAiResponse.successful[k] = { value: deserializedValue, note };
        } else if (structure) {
          const deserialized = await structure.deserialize(
            v as any,
            field.current as any,
            meta,
          );
          deserializedValue = deserialized.data;
          processAiResponse.successful[k] = {
            value: deserializedValue,
            note: null,
          };
          processAiResponse.failed[k] = deserialized.errors || [];
        }

        // Quantity fields: care_fe wires the unit picker to the UCUM
        // value set, and when the question has `answer_value_set` the
        // "Type" picker is bound to that set. Both unit and coding go
        // through the same tiered pipeline as value-set choice fields:
        // the AI returns a display string or `{display_names}`, we
        // resolve to a canonical `Code` via the value-set expansion
        // endpoint. Unresolvable entries are dropped (value alone is
        // still useful and the user can re-pick from the UI). Done
        // before the `isEqual` check below so an unchanged AI
        // suggestion isn't flagged as new.
        if (
          field.question.type === "quantity" &&
          deserializedValue !== null &&
          deserializedValue !== undefined
        ) {
          const SLOT_LABEL: Record<"unit" | "coding", string> = {
            unit: "unit",
            coding: "type",
          };
          const resolveSlot = async (
            q: any,
            key: "unit" | "coding",
            slug: string,
          ) => {
            if (!q || typeof q !== "object" || q[key] == null) return q;
            const raw = q[key];
            const resolved = await resolveValueSetResponse(
              slug,
              raw,
              false,
              searchByDisplay,
            );
            if (
              !resolved ||
              (Array.isArray(resolved) && resolved.length === 0)
            ) {
              const searched = formatSearchedDisplay(collectSearchedTerms(raw));
              processAiResponse.failed[k] = [
                ...(processAiResponse.failed[k] || []),
                `${searched} not found under ${field.friendlyName} (${SLOT_LABEL[key]})`,
              ];
              // eslint-disable-next-line @typescript-eslint/no-unused-vars
              const { [key]: _dropped, ...rest } = q;
              return rest;
            }
            return { ...q, [key]: resolved };
          };
          const resolveOne = async (q: any) => {
            let next = await resolveSlot(q, "unit", UCUM_VALUESET_SLUG);
            if (field.question.answer_value_set) {
              next = await resolveSlot(
                next,
                "coding",
                field.question.answer_value_set,
              );
            }
            return next;
          };
          deserializedValue = (
            Array.isArray(deserializedValue)
              ? await Promise.all(deserializedValue.map(resolveOne))
              : await resolveOne(deserializedValue)
          ) as ScribeDeseriliazedValue;
          processAiResponse.successful[k] = {
            value: deserializedValue,
            note,
          };
        }

        // Value-set choice fields: resolve the model output (which may be
        // a display string for Tier 1, `{code,display_names}` for Tier 2,
        // or `{display_names}` for Tier 3) into a canonical Code via the
        // value-set expansion endpoint. See `valueset-cache.ts`.
        if (
          field.question.type === "choice" &&
          field.question.answer_value_set &&
          !field.question.structured_type &&
          deserializedValue !== null &&
          deserializedValue !== undefined
        ) {
          const resolved = await resolveValueSetResponse(
            field.question.answer_value_set,
            deserializedValue,
            !!field.question.repeats,
            searchByDisplay,
          );
          if (
            resolved === null ||
            (Array.isArray(resolved) && resolved.length === 0)
          ) {
            // Surface what the model actually searched for so the
            // clinician sees a useful "<term> not found under <Field>"
            // message instead of a raw value-set slug.
            const searchedDisplay = formatSearchedDisplay(
              collectSearchedTerms(deserializedValue),
            );
            processAiResponse.failed[k] = [
              ...(processAiResponse.failed[k] || []),
              `${searchedDisplay} not found under ${field.friendlyName}`,
            ];
            return null;
          }
          deserializedValue = resolved as unknown as ScribeDeseriliazedValue;
          processAiResponse.successful[k] = {
            value: deserializedValue,
            note,
          };
        }

        // `answer_option` enum validation only applies to string-ish
        // fields. Quantity values are numbers with a unit/coding and
        // would never match a string option, so skip the check entirely.
        if (
          field.question.type !== "quantity" &&
          field.question.answer_option?.length
        ) {
          // If the field has answer options, check if the deserialized value is in the options
          const arrdeserializedValue = !Array.isArray(deserializedValue)
            ? [deserializedValue]
            : deserializedValue;

          const validOptions = [];

          for (const value of arrdeserializedValue) {
            const validOption = field.question.answer_option.find(
              (opt) =>
                String(opt.value).toLowerCase() === String(value).toLowerCase(),
            );

            if (!validOption) {
              processAiResponse.failed[k] = [
                `Value ${value} is not a valid option`,
              ];
            } else {
              validOptions.push(value);
            }
          }

          deserializedValue = !Array.isArray(deserializedValue)
            ? (validOptions[0] as ScribeDeseriliazedValue)
            : (validOptions as ScribeDeseriliazedValue);
        }

        // weird case where the note is not null, but "null" (a string)
        if (
          note &&
          (note.toLowerCase() === "null" ||
            note?.toLowerCase() === "undefined" ||
            note?.toLowerCase() === "none")
        ) {
          note = null;
        }

        if (isEqual(deserializedValue, field.current)) {
          return null;
        }

        if (
          field.question.structured_type &&
          field.question.structured_type !== "encounter"
        ) {
          const validation = structure?.toolStructure.safeParse(v);
          if (!validation?.success) {
            console.error("Validation error", v, validation?.error);
            return null;
          }
        }
        return {
          [k]: {
            value: deserializedValue,
            note,
          },
        };
      }),
    )
  )
    .filter((output) => output !== null)
    .reduce((acc, curr) => ({ ...acc, ...curr }), {});

  return {
    cleaned: changedData,
    meta: processAiResponse,
  };
};

export function shiftUTCToLocalClockTime(inputISOString: string) {
  /**
   * Shifts a UTC ISO string to the local clock time.
   * Required because the AI thinks in UTC, but we want to display the local time.
   */
  try {
    const inputDate = new Date(inputISOString);
    const tzOffsetMinutes = inputDate.getTimezoneOffset();
    const shiftedTime = new Date(
      inputDate.getTime() + tzOffsetMinutes * 60 * 1000,
    );
    return shiftedTime.toISOString();
  } catch (error) {
    console.error("Error shifting time:", error);
    return inputISOString;
  }
}

export function validateTime(
  input: string | null | undefined,
  type: "dt" | "d" | "t" = "dt",
) {
  const timeFormat =
    type === "dt"
      ? "YYYY-MM-DDTHH:mm:ssZ"
      : type === "d"
        ? "YYYY-MM-DD"
        : "HH:mm:ss";

  if (!input) {
    return null;
  }

  const date = dayjs(input, timeFormat, true);
  if (!date.isValid()) {
    return null;
  }
  return date.toISOString();
}

export async function poller(
  scribeInstanceId: string,
  type: "transcript",
  abortRef?: React.RefObject<boolean>,
  resCallback?: (res: ScribeModel) => void,
): Promise<string>;
export async function poller(
  scribeInstanceId: string,
  type: "ai_response",
  abortRef?: React.RefObject<boolean>,
  resCallback?: (res: ScribeModel) => void,
): Promise<ScribeModel["ai_response"]>;
export async function poller(
  scribeInstanceId: string,
  type: "transcript" | "ai_response",
  abortRef?: React.RefObject<boolean>,
  resCallback?: (res: ScribeModel) => void,
): Promise<string | ScribeModel["ai_response"]> {
  return new Promise((resolve, reject) => {
    const interval = setInterval(async () => {
      try {
        const res = await API.scribe.get(scribeInstanceId);
        if (abortRef && abortRef.current) {
          clearInterval(interval);
          return resolve(null);
        }
        resCallback?.(res);
        const { status, transcript, ai_response } = res;
        if (status === "FAILED" || status === "REFUSED") {
          clearInterval(interval);
          return reject(new Error("Transcription failed"));
        }

        if (
          type === "transcript" &&
          ["GENERATING_AI_RESPONSE", "COMPLETED"].includes(status) &&
          transcript !== null
        ) {
          clearInterval(interval);
          return resolve(transcript);
        }

        if (
          type === "ai_response" &&
          status === "COMPLETED" &&
          ai_response !== null
        ) {
          clearInterval(interval);
          return resolve(ai_response);
        }
      } catch (error) {
        clearInterval(interval);
        reject(error);
      }
    }, 2000);
  });
}

export async function lookupCode(
  code: string,
  display: string[],
  type: string,
) {
  try {
    if (!code) {
      throw Error(`Empty code passed to lookupCode for ${type}`);
    }

    const results = (await API.valuesets.expand(type, code)).results;
    if (!results || !results.length) {
      throw Error(`No results found for code: ${code} of type: ${type}`);
    }
    const valueset = results[0];
    const synonyms = valueset.designation
      .map((designation) =>
        designation.use?.display?.toLowerCase() === "synonym"
          ? { name: designation.value }
          : null,
      )
      .filter((s) => s !== null);

    // Fuzzy match the display name
    const fuse = new Fuse([...synonyms, { name: valueset.display }], {
      keys: ["name"],
      ignoreLocation: true,
      includeScore: true,
      threshold: 0.4,
    });

    for (const d of display) {
      const rawResults = fuse.search(d);
      const result = rawResults.filter((r) => r.score && r.score >= 1);
      if (result.length) {
        console.log(
          "Found matching code for display: ",
          display,
          "of type: ",
          type,
          "with code: ",
          code,
          synonyms
            ? synonyms.map((s) => s.name).join(", ")
            : "No synonyms found",
          "with matching score: ",
          result[0].score,
        );
        return {
          system: valueset.system,
          code: valueset.code,
          display: valueset.display,
        };
      }
    }
    throw Error(
      `No matching code found for display: ${display} of type: ${type} with code: ${code}. ${
        synonyms ? synonyms.map((s) => s.name).join(", ") : "No synonyms found"
      }`,
    );
  } catch (error) {
    console.warn(error);
    return searchByDisplay(type, display);
  }
}

/**
 * Resolve a value-set entry purely from its candidate display strings by
 * searching the value-set expansion endpoint and fuzzy-matching the top
 * results. Used as the primary path for Tier 3 (unknown system) value
 * sets and as a fallback for Tier 2 when the model-provided code can't
 * be verified.
 */
export async function searchByDisplay(
  slug: string,
  displays: string[],
): Promise<Code | null> {
  for (const d of displays) {
    if (!d) continue;
    try {
      const { results } = await API.valuesets.expand(slug, d);
      if (!results || !results.length) continue;
      const fuse = new Fuse(results, {
        keys: ["display"],
        ignoreLocation: true,
        includeScore: true,
        threshold: 0.4,
      });
      const hits = fuse.search(d);
      const best = hits[0]?.item ?? results[0];
      if (best) {
        return {
          system: best.system,
          code: best.code,
          display: best.display,
        };
      }
    } catch (err) {
      console.warn(
        `searchByDisplay failed for slug "${slug}" / display "${d}"`,
        err,
      );
    }
  }
  return null;
}

const DOSE_FORM_STOPWORDS = new Set([
  "tablet",
  "tablets",
  "capsule",
  "capsules",
  "injection",
  "injections",
  "solution",
  "suspension",
  "syrup",
  "cream",
  "ointment",
  "gel",
  "drops",
  "drop",
  "inhaler",
  "spray",
  "patch",
  "oral",
  "intravenous",
  "iv",
  "im",
  "intramuscular",
  "subcutaneous",
  "topical",
  "prefilled",
  "syringe",
  "film",
  "coated",
  "modified",
  "release",
  "extended",
  "dispersible",
  "effervescent",
  "for",
  "in",
  "and",
  "with",
  "of",
  "the",
  "product",
  "mg",
  "ml",
  "mcg",
  "g",
  "kg",
  "l",
  "unit",
  "units",
  "iu",
  "meq",
  "mmol",
]);

function extractIngredientToken(display: string): string | null {
  const normalized = display.toLowerCase().replace(/[^a-z0-9\s]+/g, " ");
  // Split only at a number that starts a word, so names like "F75" stay intact.
  const beforeStrength = normalized.split(/\b\d/)[0].trim();
  const phrase = beforeStrength || normalized;
  const tokens = phrase
    .split(/\s+/)
    .filter((t) => t.length > 2 && !DOSE_FORM_STOPWORDS.has(t));
  if (!tokens.length) return null;
  return tokens.reduce((longest, t) =>
    t.length > longest.length ? t : longest,
  );
}

// "F-75", "f75" and "F 75" all become "f 75".
function normalizePhrase(value: string): string {
  return value
    .toLowerCase()
    .replace(/([a-z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-z])/g, "$1 $2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function productMatchesDisplay(
  product: ProductKnowledgeBase,
  display: string,
  ingredient: string | null,
): boolean {
  const names = [
    product.name,
    ...(product.names || []).map((n) => n?.name),
  ].filter((n): n is string => !!n);

  // Accept when a product name appears as a whole phrase in the display name
  // (e.g. product "F75" for "F75 therapeutic milk").
  const phrase = ` ${normalizePhrase(display)} `;
  if (
    names.some((name) => {
      const n = normalizePhrase(name);
      return n.replace(/\s/g, "").length >= 3 && phrase.includes(` ${n} `);
    })
  ) {
    return true;
  }

  if (!ingredient) return false;
  const re = new RegExp(`\\b${ingredient}\\b`, "i");
  return names.some((name) => re.test(name));
}

/**
 * A spoken name is treated as a brand (e.g. "Dolo 650") when its main word
 * does not appear in any of the generic names the model resolved it to
 * (e.g. "Paracetamol 650 mg oral tablet").
 */
export function isBrandName(spoken: string, genericNames: string[]): boolean {
  const token = extractIngredientToken(spoken);
  if (!token) return false;
  const re = new RegExp(`\\b${token}\\b`, "i");
  return !genericNames.some((n) => n && re.test(n));
}

/**
 * Strict value-set search by name: unlike `searchByDisplay`, only accepts an
 * entry whose display or designation contains the name's main word, so a
 * brand never resolves to an unrelated concept.
 */
export async function searchCodeByName(
  slug: string,
  display: string,
): Promise<Code | null> {
  const token = extractIngredientToken(display);
  if (!token) return null;
  const re = new RegExp(`\\b${token}\\b`, "i");
  for (const q of new Set([display, token])) {
    try {
      const { results } = await API.valuesets.expand(slug, q);
      const matches = (results || []).filter(
        (r) =>
          (!!r.display && re.test(r.display)) ||
          (r.designation || []).some((d) => d?.value && re.test(d.value)),
      );
      if (!matches.length) continue;
      const fuse = new Fuse(matches, {
        keys: ["display"],
        ignoreLocation: true,
        threshold: 0.6,
      });
      const best = fuse.search(display)[0]?.item ?? matches[0];
      return { system: best.system, code: best.code, display: best.display };
    } catch (err) {
      console.warn(
        `searchCodeByName failed for slug "${slug}" / display "${q}"`,
        err,
      );
    }
  }
  return null;
}

export async function searchProductKnowledge(
  facilityId: string,
  displays: string[],
): Promise<ProductKnowledgeBase | null> {
  for (const d of displays) {
    if (!d) continue;
    const ingredient = extractIngredientToken(d);
    try {
      const { results } = await API.productKnowledge.list({
        facility: facilityId,
        name: d,
        status: "active",
        limit: 10,
      });
      if (!results || !results.length) continue;

      const candidates = results.filter((p) =>
        productMatchesDisplay(p, d, ingredient),
      );
      if (!candidates.length) continue;
      const fuse = new Fuse(candidates, {
        keys: ["name", "names.name"],
        ignoreLocation: true,
        includeScore: true,
        threshold: 0.4,
      });
      const best = fuse.search(d)[0]?.item ?? candidates[0];
      if (best) {
        return best;
      }
    } catch (err) {
      console.warn(
        `searchProductKnowledge failed for facility "${facilityId}" / display "${d}"`,
        err,
      );
    }
  }
  return null;
}
