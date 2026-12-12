// The address of this company's relay (edge-scripts/assistant-relay.ts), saved in Settings > Assistant.
// Each company runs its own relay with its own API keys, so there is no default: a database without an address
// gets a message pointing to Settings instead of reaching another company's relay.

export const NO_RELAY = 'NO_RELAY';
export const NO_RELAY_MESSAGE = 'No relay is set up for this company. Add its address in Settings > Assistant.';

// The relay's base URL without a trailing slash, or '' when none is set
export const relayBase = url => String(url || '').trim().replace(/\/+$/, '');

export const hasRelay = settings => !!relayBase(settings?.assistant_relay_url);
