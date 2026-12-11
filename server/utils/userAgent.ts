/**
 * User-Agent for outbound requests to third-party sites. It says who is
 * asking (no browser impersonation), so an operator can identify, contact or
 * block this server honestly. Only EWG is fetched with it today; the
 * Open Food Facts client carries its own descriptive User-Agent.
 */
export const HONEST_UA = "FirstPledgePlatform/1.0 (+https://github.com/maitreyupatel/FirstPledgePlatform)";
