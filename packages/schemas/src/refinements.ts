import { z } from "zod";

const text = z.string().refine((value) => value.trim().length > 0, "Expected nonempty text");

/**
 * What a reviewer, accepting requirements, says must also hold: a precision of them, never a change. It blocks nothing;
 * the plan carries it.
 */
export const refinementSchema = z.strictObject({ mustAlsoHold: text, requirementIds: z.array(text).min(1) });
export type Refinement = z.infer<typeof refinementSchema>;

/** Absent from a reply to a protocol that does not ask for it (feature-review before 1.3.0). */
export const refinementsSchema = z.array(refinementSchema).optional();
