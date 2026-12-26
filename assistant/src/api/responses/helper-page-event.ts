/**
 * Wire contract for the live view of a browsing helper's page
 * (`GET /helper-pages/:page/watch`), sent as server-sent events.
 */

import { z } from "zod";

/** Who is using the page, seen from this viewer. */
const HelperPageControlSchema = z.enum(["none", "starting", "yours", "other"]);
export type HelperPageControl = z.infer<typeof HelperPageControlSchema>;

/** A popup of the page's own, which holds the page up until it's answered. */
const HelperPageDialogSchema = z.object({
  number: z.number(),
  type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
  message: z.string(),
  /** What a prompt starts out with. */
  defaultValue: z.string(),
});
export type HelperPageDialog = z.infer<typeof HelperPageDialogSchema>;

const HelperPageAddressSchema = z.object({
  type: z.literal("page"),
  url: z.string(),
  title: z.string(),
  control: HelperPageControlSchema,
  dialog: HelperPageDialogSchema.optional(),
});
export type HelperPageAddress = z.infer<typeof HelperPageAddressSchema>;

const HelperPagePictureSchema = z.object({
  type: z.literal("picture"),
  number: z.number(),
  /** Base64 JPEG. */
  jpeg: z.string(),
  /** The size the page is laid out at, which input coordinates refer to. */
  width: z.number(),
  height: z.number(),
});
export type HelperPagePicture = z.infer<typeof HelperPagePictureSchema>;

export const HelperPageEventSchema = z.discriminatedUnion("type", [
  HelperPageAddressSchema,
  HelperPagePictureSchema,
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("closed") }),
]);
export type HelperPageEvent = z.infer<typeof HelperPageEventSchema>;
