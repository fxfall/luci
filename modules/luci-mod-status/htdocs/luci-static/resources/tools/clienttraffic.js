'use strict';
'require baseclass';
'require rpc';

const snapshot = rpc.declare({ object: 'luci.client-traffic', method: 'snapshot', expect: { '': {} } });

return baseclass.extend({
	pending: null,
	cached: null,
	cachedAt: -Infinity,
	interval: 3000,

	snapshot() {
		if (this.cached && performance.now() - this.cachedAt < this.interval)
			return Promise.resolve(this.cached);
		return this.request();
	},

	refresh() {
		return this.snapshot();
	},

	request() {
		if (this.pending)
			return this.pending;

		let request;
		request = L.resolveDefault(snapshot(), {}).then(data => {
			this.cached = data;
			this.cachedAt = performance.now();
			this.interval = Number(data?.interval_ms) || 3000;
			return data;
		}).finally(() => {
			if (this.pending == request)
				this.pending = null;
		});
		this.pending = request;
		return request;
	}
});
