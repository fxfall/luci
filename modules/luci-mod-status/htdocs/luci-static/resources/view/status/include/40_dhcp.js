'use strict';
'require baseclass';
'require rpc';
'require fs';
'require uci';
'require network';
'require validation';
'require poll';
'require ui';
'require tools.clienttraffic as clienttraffic';
'require tools.statuscache as statuscache';

const callLuciDHCPLeases = rpc.declare({
	object: 'luci-rpc',
	method: 'getDHCPLeases',
	expect: { '': {} }
});

const callClientSettings = rpc.declare({
 object: 'luci.client-limits', method: 'settings', expect: { '': {} }
});
const callClientLimits = rpc.declare({
 object: 'luci.client-limits', method: 'list', expect: { '': {} }
});
const callClientCounts = rpc.declare({
 object: 'luci.client-limits', method: 'counts', params: ['addresses'], expect: { '': {} }
});
const callClientArp = rpc.declare({
 object: 'luci.client-limits', method: 'arp', expect: { '': {} }
});
const callSetClientLimit = rpc.declare({
 object: 'luci.client-limits', method: 'set',
 params: ['mac', 'upload_bytes_per_sec', 'download_bytes_per_sec', 'connections'],
 expect: { '': {} }
});

const callUfpList = rpc.declare({
	object: 'fingerprint',
	method: 'fingerprint',
});

const callMeshDashboard = rpc.declare({
	object: 'luci.zte_mesh',
	method: 'get_dashboard',
	expect: { '': {} }
});

return baseclass.extend({
	title: _('Online Hosts'),
	deferFirstLoad: true,
	disableCache: true,

	// Optional enhancement: never load the helper or query OUIs without the package.
	renderHostname(host, mac, fnos, badgeEl) {
		const node = E('span', { 'style': 'display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;text-align:left' }, [
			E('span', {}, [ document.createTextNode(host || '-') ]),
			badgeEl || ''
		]);
		if (!L.hasSystemFeature('oui'))
			return node;
		if (!this.ouiLoader) {
			this.ouiLoader = Promise.all([L.resolveDefault(uci.load('oui')), new Promise(function(resolve) {
				const script = document.createElement('script');
				script.src = L.resource('oui/oui.js') + '?v=11';
				script.onload = function() { resolve(window.luciOUI); };
				script.onerror = function() { resolve(null); };
				document.head.appendChild(script);
			})]).then(function(results) {
				if (results[1])
					results[1].setDevices(uci.sections('oui', 'device'));
				return results[1];
			});
		}
		this.ouiLoader.then(function(oui) {
			if (oui)
				oui.decorate(node, mac, fnos);
		});
		return node;
	},

	clientLimits: {},

 limitFor(mac) {
  const identity = String(mac || '').toUpperCase();
  return this.clientLimits?.[this.limitAliases?.[identity] || identity] || {};
 },

 hasLimit(policy) {
  return Number(policy.upload_bytes_per_sec) > 0 ||
   Number(policy.download_bytes_per_sec) > 0 ||
   Number(policy.connections) > 0;
 },

 limitText(policy, direction) {
  const value = Number(policy[direction == 'connections' ? 'connections' : direction + '_bytes_per_sec'] || 0);
  return value ? (direction == 'connections' ? String(value) : this.formatBytes(value, 2) + '/s') : '不限';
 },

 renderLimitValue(mac, direction) {
  const policy = this.limitFor(mac);
  return E('small', {
   'class': 'luci-client-limit-value', 'data-limit-mac': mac || '',
   'data-limit-direction': direction,
   'style': 'display:' + (Number(policy[direction == 'connections' ? 'connections' : direction + '_bytes_per_sec']) > 0 ? 'block' : 'none') + ';color:#888;line-height:1.5',
   'title': direction == 'connections' ? '总连接数上限，入站与出站合计，包含硬件加速、软件加速和普通转发' : '已配置的速率上限，按线速计费'
  }, this.limitText(policy, direction));
 },

 repaintLimits() {
  document.querySelectorAll('.luci-client-limit-value').forEach(node => {
   const policy = this.limitFor(node.dataset.limitMac);
   node.textContent = this.limitText(policy, node.dataset.limitDirection);
   const direction = node.dataset.limitDirection;
   node.style.display = Number(policy[direction == 'connections' ? 'connections' : direction + '_bytes_per_sec']) > 0 ? 'block' : 'none';
   node.title = node.dataset.limitDirection == 'connections' ? '总连接数上限，入站与出站合计，包含硬件加速、软件加速和普通转发' : '已配置的速率上限，按线速计费';
  });
  document.querySelectorAll('.luci-client-limit-state').forEach(node => {
   const policy = this.limitFor(node.dataset.mac);
   node.textContent = this.hasLimit(policy) ? '已设置' : '';
  });
 },

 async handleClientLimit(client) {
  const identity = String(client.macaddr || '').toUpperCase();
  const mac = this.limitAliases?.[identity] || identity;
  const runtime = await L.resolveDefault(callClientLimits(), null);
  const policy = runtime?.limits ? runtime.limits[mac] || {} : this.limitFor(mac);
  const input = (name, value) => E('input', {
   'class': 'cbi-input-text', 'type': 'number', 'min': '0',
   'step': '0.001', 'name': name,
   'value': String(value || 0), 'style': 'width:100%'
  });
  const download = input('download', Number(policy.download_bytes_per_sec || 0) / 1048576);
  const upload = input('upload', Number(policy.upload_bytes_per_sec || 0) / 1048576);
  const connections = E('input', {
   'class': 'cbi-input-text', 'type': 'number', 'min': '0',
   'max': '65535', 'step': '1', 'name': 'connections',
   'value': String(Number(policy.connections || 0)), 'style': 'width:100%'
  });
  const error = E('div', { 'class': 'alert-message warning', 'role': 'alert', 'style': 'display:none;margin-bottom:10px' });
  let save;
  const row = (label, control) => E('div', { 'class': 'cbi-value' }, [
   E('label', { 'class': 'cbi-value-title' }, label), E('div', { 'class': 'cbi-value-field' }, control)
  ]);
  save = E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-positive', 'click': () => {
   const values = [download, upload].map(node => Number(node.value.trim()));
   const invalid = [download, upload].some(node => !node.value.trim()) ||
    values.some(v => !Number.isFinite(v) || v < 0 || v > 1000);
   if (invalid) {
    error.textContent = '速度须为 0～1000 MiB/s 的数值。';
    error.style.display = 'block';
    return;
   }
   const connRaw = connections.value.trim();
   const conn = Number(connRaw);
   if (!connRaw || !Number.isInteger(conn) || conn < 0 || conn > 65535) {
    error.textContent = '总连接数须为 0～65535 的整数。';
    error.style.display = 'block';
    return;
   }
   save.disabled = true;
   error.style.display = 'none';
   return callSetClientLimit(mac, Math.round(values[1] * 1048576),
    Math.round(values[0] * 1048576), conn).then(result => {
     if (!result?.ok)
      throw new Error((result?.error || '保存失败') + (result?.rollback_ok === false ? '；回滚失败，请检查 NPU 状态。' : ''));
     this.clientLimits[mac] = result.policy;
     statuscache.invalidate?.('client-limits.settings');

     this.repaintLimits();
     ui.hideModal();
     if (this.hasLimit(result.policy) && !result.policy.applied)
      ui.addNotification(null, E('p', '设置已保存，当前尚未生效。'), 'warning');
     else
      ui.addTimeLimitedNotification(null, E('p', '客户端限速已更新。'), 2500, 'notice');
    }).catch(err => {
     error.textContent = err.message || String(err);
     error.style.display = 'block';
    }).finally(() => { save.disabled = false; });
  } }, '保存');
  ui.showModal('客户端限速', [
   error,
   E('p', {}, [document.createTextNode((client.hostname || mac) + ' · ' + mac)]),
   E('p', { 'class': 'cbi-section-descr' }, '0 表示不限，速度单位 MiB/s（按以太网二层线速计费）；连接数限制为该客户端所有已知地址的总连接数上限（0～65535）。共用同一转发 MAC 的下级设备共享该限额。'),
   mac != identity ? E('p', { 'class': 'cbi-section-descr' }, '实际限速 MAC：' + mac + '（同一转发 MAC 下的设备共同受限）') : E([]),
   E('div', { 'class': 'cbi-map' }, [
    E('div', { 'class': 'cbi-section' }, [
     row('下载速度（MiB/s）', download),
     row('上传速度（MiB/s）', upload),
     row('总连接数上限', connections)
    ])
   ]),
   E('div', { 'class': 'button-row' }, [
    E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-neutral', 'click': () => ui.hideModal() }, '取消'),
    save
   ])
  ], 'cbi-modal');
 },

	normalizeRateAddress(ip) {
		ip = ip.replace(/\/\d+$/, '');
		const v4 = validation.parseIPv4(ip);
		if (v4)
			return v4.join('.');
		const v6 = validation.parseIPv6(ip);
		return v6 ? v6.map(word => word.toString(16)).join(':') : null;
	},

	onlineHostIPv6(host) {
		return L.toArray(host?.ip6neighbors ?? host?.ip6addrs ?? host?.ipv6);
	},

	clientAddresses(lease, hints) {
		if (lease.rateAddresses)
			return lease.rateAddresses;
		const host = hints.hosts?.[lease.macaddr?.toUpperCase()] || {};
		return Array.from(new Set([
			lease.ipaddr, ...L.toArray(lease.ipaddrs), lease.ip6addr, ...L.toArray(lease.ip6addrs),
			...L.toArray(host.ipaddrs || host.ipv4), ...this.onlineHostIPv6(host)
		].filter(Boolean).map(ip => this.normalizeRateAddress(ip)).filter(Boolean)));
	},

	formatBytes(value, precision) {
		const units = [ 'B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB' ];
		let amount = Number(value);
		if (!Number.isFinite(amount) || amount < 0)
			amount = 0;

		let unit = 0;
		while (unit < units.length - 1 && amount >= 1024) {
			amount /= 1024;
			unit++;
		}

		return (unit ? amount.toFixed(precision) : Math.round(amount).toString()) + ' ' + units[unit];
	},

	trafficAddressKey(ip) {
		const v4 = validation.parseIPv4(ip);
		if (v4) return v4.join('.');
		const v6 = validation.parseIPv6(ip);
		return v6 ? v6.flatMap(word => [word >> 8, word & 255]).join(',') : null;
	},

	rateValue(data, direction, mac, online, addresses, forwardingMACs, countAddresses, sharedForwarding) {
		if (direction == 'connections') {
			if (!this.ipConnectionCounts?.ready || !mac) return [-1, '-'];
			const ips = [...new Set(countAddresses || [])];
			let total = 0, flowCount = 0;
			for (const ip of ips) {
				total += Number(this.ipConnectionCounts.addresses?.[ip] || 0);
			}
			if (data?.connections_ready && sharedForwarding) {
				const forwarding = new Set((forwardingMACs || []).map(value => value.toUpperCase()));
				for (const ip of ips)
					for (const row of data.addresses?.[this.trafficAddressKey(ip)] || [])
						if (!forwarding.size || forwarding.has(String(row.client_mac || '').toUpperCase()))
							flowCount += Number(row.hw_connections || 0);
			}
			else if (data?.connections_ready)
				flowCount = Number(data.clients?.[mac.toUpperCase()]?.hw_connections || 0);
			return [total, data?.connections_ready ? `${total} (${flowCount})` : String(total)];
		}
		let client = data?.clients?.[mac?.toUpperCase()];
		const ipMode = Array.isArray(addresses);
		const ipAvailable = !ipMode || data?.ip_accounting;
		if (ipMode) {
			client = {};
			for (const ip of new Set(addresses)) {
				const key = this.trafficAddressKey(ip);
				const candidates = (data?.addresses?.[key] || []).filter(row =>
					!forwardingMACs?.length || forwardingMACs.includes(row.client_mac));
				if (candidates.length > 1) return [-1, '-'];
				for (const row of candidates)
					for (const field of ['upload_bytes_per_sec', 'download_bytes_per_sec',
						'total_upload', 'total_download', 'connections'])
						client[field] = (client[field] || 0) + Number(row[field] || 0);
			}
		}
		if (direction == 'total') {
			if (!data?.ready || !mac || !ipAvailable)
				return [-1, '-'];
			const upload = Number(client?.total_upload || 0);
			const download = Number(client?.total_download || 0);
			return [upload + download, upload || download
				? this.formatBytes(upload, 2) + ' / ' + this.formatBytes(download, 2)
				: this.formatBytes(0, 2)];
		}
		if (!data?.ready || !mac || !ipAvailable)
			return [-1, '-'];
		const value = Number(client?.[direction == 'upload' ? 'upload_bytes_per_sec' : 'download_bytes_per_sec'] || 0);
		return [value, this.formatBytes(value, 1) + '/s'];
	},

	rateCell(lease, direction, online) {
	  const countAddresses = [...new Set([...L.toArray(lease.ipaddrs), ...L.toArray(lease.ip6addrs)]
	   .map(ip => this.normalizeRateAddress(ip)).filter(Boolean))];
  const value = this.rateValue(this.rateData, direction, lease.macaddr, online,
   lease.sharedForwarding ? lease.activeAddresses : undefined, lease.forwardingMACs, countAddresses,
   lease.sharedForwarding);
  const live = E('span', {
   'class': 'luci-client-rate', 'data-direction': direction,
   'data-online': online === false ? '0' : '1', 'data-mac': lease.macaddr || '',
   'data-addresses': lease.sharedForwarding ? JSON.stringify(lease.activeAddresses) : null,
   'data-count-addresses': direction == 'connections' ? JSON.stringify(countAddresses) : null,
   'data-shared-forwarding': lease.sharedForwarding ? '1' : '0',
   'data-forwarding-macs': JSON.stringify(lease.forwardingMACs || []),
   'title': direction == 'upload' || direction == 'download'
    ? 'flowtable 统一输出硬件与软件加速流量；不含未进入 flowtable 的普通慢路径流量' : null
  }, value[1]);
  if (direction == 'total')
   return [value[0], live];
  return [value[0], E('div', { 'class': 'luci-client-rate-cell' }, [
   this.renderLimitValue(lease.macaddr, direction), live
  ])];
 },

	initLeaseTable(table) {
		const widget = new L.ui.Table(table);
		const update = widget.update;
		widget.update = function(...args) {
			const result = update.apply(this, args);
			this.node.querySelectorAll('.cbi-section-actions').forEach(cell => {
				cell.style.setProperty('text-align', 'center', 'important');
			});
			return result;
		};
		const derive = widget.deriveSortKey;
		widget.deriveSortKey = function(value, index) {
			return Array.isArray(value) ? Number(value[0]) : derive.call(this, value, index);
		};
		const totalIndex = Array.from(table.querySelectorAll('th')).findIndex(th => th.dataset.totalTraffic);
		if (!widget.getActiveSortState())
			widget.sortState = [totalIndex, true];
		L.dom.bindClassInstance(table, widget);
	},

	updateLeaseOrder(table) {
		const widget = L.dom.findClassInstance(table);
		if (!widget)
			return;
		// Keep the table widget's raw keys current for subsequent header clicks.
		for (const row of widget.data || [])
			for (const value of row)
				if (Array.isArray(value) && (value[1]?.matches?.('.luci-client-rate') || value[1]?.querySelector?.('.luci-client-rate')))
					value[0] = Number(value[1].closest('td')?.dataset.value ?? -1);
		const sorting = widget.getActiveSortState();
		if (sorting) {
			const rows = Array.from(table.querySelectorAll('tr')).filter(row => row.querySelector('.luci-client-rate'));
			const key = row => {
				const cell = row.children[sorting[0]];
				return cell.hasAttribute('data-value') ? Number(cell.dataset.value) : widget.deriveSortKey(cell.querySelector('a[data-value]') || cell, sorting[0]);
			};
			const sorted = rows.slice().sort((a, b) => {
				const av = key(a), bv = key(b);
				const cmp = typeof av == 'number' && typeof bv == 'number' ? av - bv : L.naturalCompare(av, bv);
				return sorting[1] ? -cmp : cmp;
			});
			if (sorted.some((row, i) => row !== rows[i]))
				for (const row of sorted)
					row.parentElement.appendChild(row);
		}
	},

	stopRateTimer() {
		window.clearTimeout(this.rateTimer);
		this.rateTimer = null;
	},

	scheduleRatePoll(delay) {
		this.stopRateTimer();
		if (this.rateStopped || this.hide || document.hidden || !poll.active())
			return;
		this.rateTimer = window.setTimeout(() => {
			this.rateTimer = null;
			this.refreshRates();
		}, Math.max(100, Math.min(30000, Number(delay) || 3000)));
	},

	initRatePolling(delay) {
		if (!this.rateLifecycle) {
			this.rateLifecycle = true;
			const resume = () => {
				if (!this.rateSampling)
					this.scheduleRatePoll(100);
			};
			document.addEventListener('poll-start', resume);
			document.addEventListener('poll-stop', () => this.stopRateTimer());
			document.addEventListener('visibilitychange', () => {
				if (document.hidden)
					this.stopRateTimer();
				else
					resume();
			});
			window.addEventListener('pagehide', () => {
				this.rateStopped = true;
				this.stopRateTimer();
			});
			window.addEventListener('pageshow', () => {
				if (this.rateStopped) {
					this.rateStopped = false;
					resume();
				}
			});
		}
		if (this.rateTimer == null && !this.rateSampling)
			this.scheduleRatePoll(delay);
	},

	refreshRates() {
		const cells = document.querySelectorAll('.luci-client-rate');
		if (!cells.length || this.hide || document.hidden || !poll.active())
			return Promise.resolve();
		if (this.rateSampling)
			return this.rateSampling;

		let nextPoll = 3000;
		const addresses = [...new Set([...cells].filter(cell => cell.dataset.direction == 'connections')
			.flatMap(cell => JSON.parse(cell.dataset.countAddresses || '[]')))];
		const batches = [];
		for (let i = 0; i < addresses.length; i += 80)
			batches.push(addresses.slice(i, i + 80));
		const countsRequest = Promise.all((batches.length ? batches : [[]]).map(batch =>
			L.resolveDefault(callClientCounts(batch), { ready: false, addresses: {} }))).then(parts => ({
			ready: parts.every(part => part.ready),
			addresses: Object.assign({}, ...parts.map(part => part.addresses || {}))
		}));
		const sample = Promise.all([clienttraffic.refresh(), countsRequest]).then(([data, counts]) => {
			nextPoll = Number(data?.next_poll_ms) || Number(data?.interval_ms) || 3000;
			const trafficChanged = this.rateData?.sample !== data?.sample ||
				this.rateData?.ready !== data?.ready;
			const previous = this.ipConnectionCounts;
			const countsChanged = previous?.ready !== counts.ready || addresses.some(ip =>
				previous?.addresses?.[ip] !== counts.addresses?.[ip]);
			this.ipConnectionCounts = counts;
			this.rateData = data?.ready ? data : null;
			if (!trafficChanged && !countsChanged)
				return;

			document.querySelectorAll('.luci-client-rate').forEach(cell => {
				const value = this.rateValue(this.rateData,
					cell.dataset.direction, cell.dataset.mac, cell.dataset.online !== '0',
     cell.dataset.addresses ? JSON.parse(cell.dataset.addresses) : undefined,
     JSON.parse(cell.dataset.forwardingMacs || '[]'),
     JSON.parse(cell.dataset.countAddresses || '[]'),
     cell.dataset.sharedForwarding == '1');
				if (cell.textContent !== value[1])
					cell.textContent = value[1];
				cell.closest('td')?.setAttribute('data-value', value[0]);
			});
			document.querySelectorAll('#status_leases').forEach(table => this.updateLeaseOrder(table));
		});

		this.rateSampling = sample.finally(() => {
			this.rateSampling = null;
			this.scheduleRatePoll(nextPoll);
		});
		return this.rateSampling;
	},

	load() {
		const hints = network.getHostHints();

		return Promise.all([
			callLuciDHCPLeases(),
			hints,
			L.hasSystemFeature('ufpd') ? callUfpList() : null,
			L.resolveDefault(statuscache.get('client-limits.settings', callClientSettings, 30000), { limits: {} }),
			L.resolveDefault(callClientArp(), null).then(res =>
				typeof res?.data == 'string' ? res.data : L.resolveDefault(fs.read('/proc/net/arp'), '')),
			L.resolveDefault(clienttraffic.snapshot(), {}),
			L.resolveDefault(statuscache.get('zte-mesh.dashboard', callMeshDashboard, 10000), null),
			uci.load('dhcp'),
			L.resolveDefault(uci.load('luci'))
		]);
	},

	render([dhcp_leases, host_hints, ufp_list, client_limits, arp, traffic, mesh_dash]) {
		this.rateData = traffic;
		this.clientLimits = client_limits?.limits || {};
		this.meshNodesByMac = {};
		this.meshClientVia = {};
		if (mesh_dash && Array.isArray(mesh_dash.nodes)) {
			for (const mn of mesh_dash.nodes) {
				if (mn.role !== 'agent')
					continue;
				const mmac = String(mn.al_mac || mn.br_mac || '').toUpperCase();
				if (mmac)
					this.meshNodesByMac[mmac] = mn;
				for (const mc of (mn.clients || [])) {
					const cmac = String(mc.mac || '').toUpperCase();
					if (cmac && !this.meshClientVia[cmac])
						this.meshClientVia[cmac] = mn;
				}
			}
		}
		this.initRatePolling(Number(traffic?.next_poll_ms) || Number(traffic?.interval_ms) || 3000);
		if (L.hasSystemFeature('dnsmasq') || L.hasSystemFeature('odhcpd'))
			return this.renderLeases(dhcp_leases, host_hints, ufp_list, arp);

		return null;
	},

	arpLeases(arp) {
		const leases = [];
		for (const line of String(arp || '').trim().split(/\n/)) {
			const fields = line.trim().split(/\s+/);
			if (fields.length != 6 || !/^br-lan(?:\.[0-9]+)?$/.test(fields[5]) ||
			    !(parseInt(fields[2], 16) & 2) || !validation.parseIPv4(fields[0]) ||
			    !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(fields[3]) ||
			    fields[3] == '00:00:00:00:00:00' || (parseInt(fields[3].slice(0, 2), 16) & 1))
				continue;
			leases.push({ ipaddr: fields[0], macaddr: fields[3].toUpperCase(), interface: fields[5], _fromARP: true });
		}
		return leases;
	},

	mergeLeases(leases, leases6, hints) {
		const clients = new Map();
		const owners = new Map();
		const normalizeMAC = mac => /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac || '') &&
			mac != '00:00:00:00:00:00' && !(parseInt(mac.slice(0, 2), 16) & 1)
			? mac.toUpperCase() : null;
		const addresses = lease => [lease.ipaddr, ...L.toArray(lease.ipaddrs),
			lease.ip6addr, ...L.toArray(lease.ip6addrs)].filter(Boolean);
		// DHCP identifies the endpoint; ARP can identify only its translated next hop.
		const leaseOwners = new Map(), forwarding = new Map(), forwardOwners = new Map();
		const flowActiveIPs = new Set();
		for (const lease of [...leases, ...leases6]) {
			if (lease._fromARP || lease._historical) continue;
			const mac = normalizeMAC(lease.macaddr);
			if (!mac) continue;
			for (const ip of addresses(lease)) {
				const key = this.normalizeRateAddress(ip);
				if (!leaseOwners.has(key)) leaseOwners.set(key, new Set());
				leaseOwners.get(key).add(mac);
			}
		}
		for (const lease of leases) {
			if (!lease._fromARP || lease._historical) continue;
			const ip = this.normalizeRateAddress(lease.ipaddr), mac = normalizeMAC(lease.macaddr);
			if (!ip || !mac) continue;
			forwarding.set(ip, mac);
		}
		// Active flow records describe the actual forwarding path. Prefer their
		// next-hop MAC over ARP, but never treat it as the endpoint identity.
		if (this.rateData?.ready && this.rateData?.ip_accounting) {
			const candidates = new Set([...leases, ...leases6].flatMap(addresses));
			for (const host of Object.values(hints.hosts || {}))
				for (const ip of [...L.toArray(host.ipaddrs || host.ipv4), ...this.onlineHostIPv6(host)])
					candidates.add(ip);
			for (const ip of candidates) {
				const rows = this.rateData.addresses?.[this.trafficAddressKey(ip)] || [];
				const macs = new Set(rows.filter(row => Number(row.connections) > 0)
					.map(row => normalizeMAC(row.client_mac)).filter(Boolean));
				if (macs.size == 1) {
					forwarding.set(this.normalizeRateAddress(ip), macs.values().next().value);
					if (rows.some(row => Number(row.connections) > 0 &&
					    (Number(row.upload_bytes_per_sec) > 0 || Number(row.download_bytes_per_sec) > 0)))
						flowActiveIPs.add(this.normalizeRateAddress(ip));
				}
			}
		}
		// Host hints can retain endpoint identities even when the lease RPC omits
		// them. Exclude the ARP next hop itself; never use hints to override a
		// current DHCP owner or choose among conflicting endpoint candidates.
		const hintedOwners = new Map();
		for (const [rawMAC, host] of Object.entries(hints.hosts || {})) {
			const mac = normalizeMAC(rawMAC);
			if (!mac) continue;
			for (const rawIP of [...L.toArray(host.ipaddrs || host.ipv4), ...this.onlineHostIPv6(host)]) {
				const ip = this.normalizeRateAddress(rawIP);
				if (!ip || !forwarding.has(ip) || forwarding.get(ip) == mac) continue;
				if (!hintedOwners.has(ip)) hintedOwners.set(ip, new Set());
				hintedOwners.get(ip).add(mac);
			}
		}
		for (const [ip, candidates] of hintedOwners) {
			if (leaseOwners.has(ip) || candidates.size != 1) continue;
			leaseOwners.set(ip, candidates);
		}
		// Rebuild after hints: a lone changed MAC still cannot prove sharing.
		forwardOwners.clear();
		for (const [ip, mac] of forwarding) {
			if (!forwardOwners.has(mac)) forwardOwners.set(mac, new Set());
			const candidates = leaseOwners.get(ip);
			forwardOwners.get(mac).add(candidates?.size == 1 ? candidates.values().next().value : mac);
		}
		const sharedMACs = new Set([...forwardOwners].filter(([, owners]) => owners.size > 1).map(([mac]) => mac));
		leases = leases.map(lease => {
			if (!lease._fromARP) return lease;
			const ip = this.normalizeRateAddress(lease.ipaddr), owners = leaseOwners.get(ip);
			if (owners?.size == 1)
				return {...lease, macaddr: owners.values().next().value};
			return sharedMACs.has(normalizeMAC(lease.macaddr)) ? {...lease, _identityKey: 'ip4:' + ip, hostname: ip} : lease;
		});
		const addOwner = (ip, mac) => {
			const address = this.normalizeRateAddress(ip);
			if (!address || !mac)
				return;
			if (!owners.has(address))
				owners.set(address, new Set());
			owners.get(address).add(mac);
		};
		for (const [mac, host] of Object.entries(hints.hosts || {}))
			for (const ip of [...L.toArray(host.ipaddrs || host.ipv4), ...this.onlineHostIPv6(host)])
				addOwner(ip, normalizeMAC(mac));
		for (const lease of [...leases, ...leases6])
			for (const ip of addresses(lease))
				addOwner(ip, normalizeMAC(lease.macaddr));

		for (const [family, list] of [[4, leases], [6, leases6]]) {
			for (const lease of list) {
				let mac = normalizeMAC(lease.macaddr);
				if (!mac) {
					const matches = new Set();
					for (const ip of addresses(lease))
						for (const owner of owners.get(this.normalizeRateAddress(ip)) || [])
							matches.add(owner);
					if (matches.size == 1)
						mac = matches.values().next().value;
				}
				// DUID/IAID only deduplicate the same unidentified lease and its history;
				// they never join it to a different IPv4 record based on hostname.
				const unknown = lease.duid ? [family, lease.duid.toLowerCase(), lease.iaid?.toLowerCase(), lease.interface] :
					addresses(lease).length ? [family, ...addresses(lease).map(ip => this.normalizeRateAddress(ip))] : null;
				const key = lease._identityKey || mac || (unknown ? JSON.stringify(unknown) : Symbol());
				if (!clients.has(key))
					clients.set(key, { macaddr: mac, hostname: lease.hostname, identityUnknown: !!lease._identityKey,
						ipaddrs: [], ip6addrs: [], interfaces: [], leases: [], leases6: [], activeAddresses: [] });
				const client = clients.get(key);
				client.hostname ||= lease.hostname;
				if (lease.interface && !client.interfaces.includes(lease.interface))
					client.interfaces.push(lease.interface);
				const ips = family == 4 ? client.ipaddrs : client.ip6addrs;
				for (const ip of addresses(lease)) {
					const address = this.normalizeRateAddress(ip);
					if (address && !lease._historical && !client.activeAddresses.includes(address))
						client.activeAddresses.push(address);
					if (address && !ips.some(value => this.normalizeRateAddress(value) == address))
						ips.push(ip);
				}
				const records = family == 4 ? client.leases : client.leases6;
				if (!lease._historical && !records.some(record => family == 4 ? record.ipaddr == lease.ipaddr :
					record.duid?.toLowerCase() == lease.duid?.toLowerCase() && record.iaid == lease.iaid))
					records.push(Object.assign({}, lease, { macaddr: mac }));
			}
		}
		// Host hints can know online SLAAC/neighbor IPv6 addresses absent from
		// DHCPv6 leases. Attach only currently online neighbor IPv6 addresses.
		for (const [rawMAC, host] of Object.entries(hints.hosts || {})) {
			const mac = normalizeMAC(rawMAC);
			const client = mac && clients.get(mac);
			if (!client || client.identityUnknown)
				continue;
			for (const ip of this.onlineHostIPv6(host)) {
				const address = this.normalizeRateAddress(ip);
				if (!address)
					continue;
				if (!client.ip6addrs.some(value => this.normalizeRateAddress(value) == address))
					client.ip6addrs.push(ip);
				if (!client.activeAddresses.includes(address))
					client.activeAddresses.push(address);
			}
		}
		if (this.rateData?.ready && this.rateData?.ip_accounting) {
			for (const rows of Object.values(this.rateData.addresses || {})) {
				for (const row of rows || []) {
					if (Number(row.connections) <= 0 || !String(row.client_ip || '').includes(':'))
						continue;
					const mac = normalizeMAC(row.client_mac);
					if (!mac || sharedMACs.has(mac))
						continue;
					const client = clients.get(mac);
					const address = this.normalizeRateAddress(row.client_ip);
					if (!client || client.identityUnknown || !address)
						continue;
					if (!client.ip6addrs.some(value => this.normalizeRateAddress(value) == address))
						client.ip6addrs.push(row.client_ip);
					if (!client.activeAddresses.includes(address))
						client.activeAddresses.push(address);
				}
			}
		}
		this.limitAliases = {};
		for (const client of clients.values()) {
			client.hostname = this.configuredClientName(client) || client.hostname;
			client.flowActive = client.activeAddresses.some(ip => flowActiveIPs.has(ip));
			client.forwardingMACs = [...new Set(client.activeAddresses.map(ip => forwarding.get(ip)).filter(Boolean))];
			// Identity comes from DHCP; a different forwarding MAC must never
			// create another device or redirect its counters to the MAC aggregate.
			if (client.macaddr && client.forwardingMACs.length == 1)
				this.limitAliases[client.macaddr.toUpperCase()] = client.forwardingMACs[0].toUpperCase();
			client.forwardingMismatch = !!client.macaddr && client.forwardingMACs.some(mac => mac != client.macaddr);
			client.sharedForwarding = client.forwardingMismatch || client.forwardingMACs.some(mac => sharedMACs.has(mac));
			const current = { macaddr: client.macaddr, ipaddrs: client.activeAddresses };
			client.rateAddresses = client.activeAddresses.length ? this.clientAddresses(current, hints) : [];
		}
		return Array.from(clients.values());
	},

	configuredClientName(client) {
		if (client.identityUnknown)
			return null;
		const mac = client.macaddr?.toUpperCase();
		const duids = new Set(client.leases6.map(lease => lease.duid?.toLowerCase()).filter(Boolean));
		const names = new Set();
		for (const host of uci.sections('dhcp', 'host')) {
			if (host.enable == '0' || !host.name)
				continue;
			const macs = L.toArray(host.mac).map(value => value.toUpperCase());
			const ids = L.toArray(host.duid).map(value => value.toLowerCase());
			if ((mac && macs.includes(mac)) || ids.some(id => duids.has(id)))
				names.add(host.name);
		}
		// Conflicting reservations must not arbitrarily rename a shared identity.
		return names.size == 1 ? names.values().next().value : null;
	},

	isClientOnline(client, onlineMACs, onlineIPs) {
		return !!client.flowActive || (client.sharedForwarding ? client.activeAddresses.some(ip => onlineIPs.has(ip)) :
			onlineMACs.has(client.macaddr));
	},

	leaseActions(client) {
  const mac = client.macaddr || '';
  const policy = this.limitFor(mac);
  return E('div', { 'style': 'display:flex;flex-direction:column;gap:4px;align-items:center' }, [
   E('button', {
    'type': 'button',
    'class': 'btn cbi-button cbi-button-apply',
    'click': () => this.handleClientLimit(client), 'disabled': !mac || null
   }, '设置限速'),
   E('small', { 'class': 'luci-client-limit-state', 'data-mac': mac, 'style': 'color:#888' },
    this.hasLimit(policy) ? '已设置' : '')
  ]);
 },

	renderLeases(dhcp_leases, host_hints, macaddr, arp) {
		const arpClients = this.arpLeases(arp);
		const currentLeases = Array.isArray(dhcp_leases.dhcp_leases) ? dhcp_leases.dhcp_leases : [];
		const currentLeases6 = (Array.isArray(dhcp_leases.dhcp6_leases) ? dhcp_leases.dhcp6_leases : [])
			.filter(lease => lease.expires !== 0);
		// Retain only IPv4 lease history; never persist offline IPv6 addresses.
		this.clientHistory ||= { ipv4: new Map() };
		const rememberIPv4 = lease => {
			const mac = lease.macaddr?.toUpperCase() || '';
			const address = lease.ipaddr || '';
			const key = `${mac}|${lease.interface || ''}|${address}`;
			const previous = this.clientHistory.ipv4.get(key) || {};
			this.clientHistory.ipv4.set(key, Object.assign({}, previous, lease, { _historical: true }));
		};
		for (const lease of [...currentLeases, ...arpClients])
			rememberIPv4(lease);
		const leases = [...currentLeases, ...arpClients, ...this.clientHistory.ipv4.values()];
		const leases6 = currentLeases6;
		const clients = this.mergeLeases(leases, leases6, host_hints);
		const showIPv6 = uci.get('luci', 'main', 'show_client_ipv6') === '1';

		// Failed neighbours can retain their MAC in /proc/net/arp with flags 0x0.
		const onlineMACs = new Set(arpClients.map(client => client.macaddr));
		const onlineIPs = new Set(arpClients.map(client => this.normalizeRateAddress(client.ipaddr)));
		const liveIPv6 = new Set();
		const leasedIPv6 = new Set();
		for (const host of Object.values(host_hints.hosts || {}))
			for (const ip of this.onlineHostIPv6(host)) {
				const address = this.normalizeRateAddress(ip);
				if (address)
					liveIPv6.add(address);
			}
		for (const lease of currentLeases6)
			for (const ip of [lease.ip6addr, ...L.toArray(lease.ip6addrs)].filter(Boolean)) {
				const address = this.normalizeRateAddress(ip);
				if (address)
					leasedIPv6.add(address);
			}
		const visibleClients = [];
		for (const client of clients) {
			const online = this.isClientOnline(client, onlineMACs, onlineIPs);
			const keepIPv6 = new Set();
			client.ip6addrs = client.ip6addrs.filter(ip => {
				const address = this.normalizeRateAddress(ip);
				if (!address)
					return false;
				const flows = this.rateData?.addresses?.[this.trafficAddressKey(address)] || [];
				const active = liveIPv6.has(address) ||
					flows.some(row => Number(row.connections) > 0) ||
					(online && leasedIPv6.has(address));
				if (active)
					keepIPv6.add(address);
				return active;
			});
			client.activeAddresses = client.activeAddresses.filter(ip => !ip.includes(':') || keepIPv6.has(ip));
			client.rateAddresses = client.rateAddresses.filter(ip => !ip.includes(':') || keepIPv6.has(ip));
			if (client.ipaddrs.length || client.ip6addrs.length || online)
				visibleClients.push(client);
		}
		if (!visibleClients.length)
			return E('em', '暂无在线设备');
		const machints = host_hints.getMACHints(false);
		const isReadonlyView = !L.hasViewPermission();

		const table = E('table', { 'id': 'status_leases', 'class': 'table leases client-columns' }, [
			E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, '在线'),
				E('th', { 'class': 'th', 'style': 'text-align:left' }, '主机名'),
				E('th', { 'class': 'th' }, 'IPv4 地址'),
				...(showIPv6 ? [E('th', { 'class': 'th client-ipv6' }, 'IPv6 地址')] : []),
				E('th', { 'class': 'th client-mac' }, 'MAC 地址'),
				E('th', { 'class': 'th client-rate' }, '上传速度'),
				E('th', { 'class': 'th client-rate' }, '下载速度'),
				E('th', { 'class': 'th client-total', 'data-total-traffic': '1',
					'title': '由内核 flowtable 合并硬件与软件加速流量；网络命名空间销毁或重启后清零' }, '总流量 (↑ / ↓)'),
				E('th', { 'class': 'th client-rate', 'title': '全部 Conntrack 连接数（其中进入 Flowtable 的连接数）；按该设备 IPv4/IPv6 地址汇总' }, '连接数'),
				isReadonlyView ? E([]) : E('th', { 'class': 'th cbi-section-actions center' }, '客户端限速')
			])
		]);

		this.initLeaseTable(table);
		cbi_update_table(table, visibleClients.map(client => {
			const macUp = String(client.macaddr || '').toUpperCase();
			const meshNode = this.meshNodesByMac?.[macUp] || null;
			const meshVia = !meshNode ? (this.meshClientVia?.[macUp] || null) : null;
			const hint = machints.find(h => h[0].toUpperCase() == macUp);
			const host = (meshNode ? (meshNode.alias || meshNode.model) : null) || client.hostname || hint?.[1];
			const vendor = macaddr?.[client.macaddr?.toLowerCase()]?.vendor;
			const online = this.isClientOnline(client, onlineMACs, onlineIPs);
			const status = online ? '在线' : '离线';
			let meshBadge = null;
			if (meshNode) {
				meshBadge = E('a', {
					'href': L.url('admin/network/zte-mesh'),
					'title': 'Mesh 子节点 (' + (meshNode.backhaul_port ? (meshNode.backhaul_port + ' · ') : '') + (meshNode.link_tx_mbps >= 2400 ? '2.5G' : ((meshNode.link_tx_mbps || 1000) + 'M')) + ')',
					'style': 'display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;text-decoration:none;background:rgba(5,150,105,0.12);color:#059669;white-space:nowrap'
				}, [ 'Mesh 子路由' ]);
			} else if (meshVia) {
				meshBadge = E('a', {
					'href': L.url('admin/network/zte-mesh'),
					'title': '通过 Mesh 节点 ' + (meshVia.alias || meshVia.model) + ' 接入',
					'style': 'display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:500;text-decoration:none;background:rgba(37,99,235,0.10);color:#2563eb;white-space:nowrap'
				}, [ '经由 ' + (meshVia.alias || meshVia.model || 'Mesh') ]);
			}
			const columns = [
				[online ? 1 : 0, E('span', {
					'class': 'luci-client-online',
					'role': 'img', 'aria-label': status, 'title': status,
					'style': 'display:inline-block;width:10px;height:10px;border-radius:50%;background-color:' + (online ? '#28a745' : '#dc3545')
				})],
				this.renderHostname(host, client.macaddr, meshNode ? { isRouter: true } : false, meshBadge),
				client.ipaddrs.length ? E('div', {}, client.ipaddrs.map(ipaddr =>
					E('div', client.activeAddresses.includes(this.normalizeRateAddress(ipaddr)) ? {} : { 'style': 'opacity:.55', 'title': '租约已过期' },
						ipaddr))) : '-',
				...(showIPv6 ? [client.ip6addrs.length ? E('div', { 'style': 'overflow-wrap:anywhere' },
					client.ip6addrs.map(ip => E('div', {}, ip))) : '-'] : []),
				client.identityUnknown ? `转发MAC: ${client.macaddr}` :
					vendor ? `${client.macaddr} (${vendor})` : client.macaddr || '-',
				this.rateCell(client, 'upload', online),
				this.rateCell(client, 'download', online),
				this.rateCell(client, 'total'),
				this.rateCell(client, 'connections', online)
			];
			if (!isReadonlyView)
				columns.push(this.leaseActions(client));
			return columns;
		}), E('em', '暂无在线设备'));
		this.updateLeaseOrder(table);
		return table;
	},

});
