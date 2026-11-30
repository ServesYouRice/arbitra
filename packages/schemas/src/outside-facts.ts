import { z } from "zod";

const text = z.string().refine((value) => value.trim().length > 0, "Expected nonempty text");

/**
 * A fact no file of the repository settles, such as a provider's current price or a server's state: what to verify,
 * and the requirements it bears on. It blocks nothing; the plan says to verify it.
 */
export const outsideFactSchema = z.strictObject({ toVerify: text, requirementIds: z.array(text).min(1) });
export type OutsideFact = z.infer<typeof outsideFactSchema>;

/** Absent from a reply to a protocol that does not ask for it (feature-exploration and feature-review before 1.1.0). */
export const outsideFactsSchema = z.array(outsideFactSchema).optional();
