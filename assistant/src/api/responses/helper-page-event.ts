/**
 * Wire contract for the live view of a browsing helper's page
 * (`GET /helper-pages/:page/watch`), sent as server-sent events.
 */

import { z } from "zod";

/** Who is using the page, seen from this viewer. */
const HelperPageControlSchema = z.enum(["none", "starting", "yours", "other"]);
export type HelperPageControl = z.infer<typeof HelperPageControlSchema>;

const HelperPageAddressSchema = z.object({
  type: z.literal("page"),
  url: z.string(),
  title: z.string(),
  control: HelperPageControlSchema,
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
