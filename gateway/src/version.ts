import gatewayPkg from "../package.json" with { type: "json" };

/** The release number. `clients/macos/scripts/release.ts` sets it. */
export const APP_VERSION: string = gatewayPkg.version;

/**
 * Header name for the assistant version returned in every gateway response.
 * Allows the platform to trace which build handled a request.
 */
export const VERSION_HEADER_NAME = "X-Vellum-Assistant-Version";

export const VERSION_HEADER_VALUE: string = APP_VERSION;
