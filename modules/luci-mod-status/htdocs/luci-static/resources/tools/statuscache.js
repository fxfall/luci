'use strict';
'require baseclass';

let round = new Map();
const metadata = new Map();

return baseclass.extend({
	/* Only the overview coordinator advances the round. No timers or workers. */
	begin() {
		round = new Map();
	},

	invalidate(key) {
		metadata.delete(key);
		round.delete(key);
	},

	get(key, loader, ttl) {
		const cache = ttl > 0 ? metadata : round;
		const old = cache.get(key);
		if (old && (old.pending || !ttl || Date.now() < old.expires))
			return old.promise;

		const entry = { pending: true, expires: 0 };
		entry.promise = Promise.resolve().then(loader).then(value => {
			entry.pending = false;
			entry.expires = Date.now() + (ttl || 0);
			return value;
		}, error => {
			if (cache.get(key) === entry)
				cache.delete(key);
			throw error;
		});
		cache.set(key, entry);
		return entry.promise;
	}
});
