'use strict';
'require baseclass';
'require fs';
'require network';
'require rpc';
'require uci';
'require ui';


/* returns per odhcp6c active interface JSON like:
{"result":{"eth1":{"dhcp_solicit":3,"dhcp_advertise":3,"dhcp_request":3,...}}} */
const callOdhcp6cStats = rpc.declare({
	object: 'luci',
	method: 'getOdhcp6cStats',
	expect: { '': {} },
});

var callOnlineUsers = rpc.declare({
        object: 'luci',
        method: 'getOnlineUsers'
});

const callPonStatus = rpc.declare({
	object: 'luci.zte-pon',
	method: 'status_json',
	expect: { '': {} }
});

const PON_MODE_SPEEDS = {
	'0': [1250, 1250],
	'epon': [1250, 1250],
	'1gepon': [1250, 1250],
	'epon-1g': [1250, 1250],
	'1': [10000, 1000],
	'10gepon': [10000, 1000],
	'10gepon_asym': [10000, 1000],
	'10gepon-asym': [10000, 1000],
	'epon-10g': [10000, 1000],
	'xepon': [10000, 1000],
	'4': [10000, 10000],
	'10gepon_sym': [10000, 10000],
	'10gepon-sym': [10000, 10000],
	'6': [2500, 1250],
	'gpon': [2500, 1250],
	'2.5g-gpon': [2500, 1250],
	'7': [10000, 2500],
	'xgpon': [10000, 2500],
	'xg-pon': [10000, 2500],
	'10gpon': [10000, 2500],
	'8': [10000, 10000],
	'xgspon': [10000, 10000],
	'xgs-pon': [10000, 10000]
};

function parsePonCapacity(res, uciMode, uciDev) {
	let mode = '', modeId = '', netdev = '';
	if (res && res.code === 0 && typeof res.stdout === 'string') {
		try {
			const data = JSON.parse(res.stdout);
			const drv = data?.driver;
			if (drv) {
				mode = String(drv.mode ?? '').trim().toLowerCase();
				modeId = String(drv.mode_id ?? '').trim();
			}
			netdev = String(data?.netdev?.name || data?.config?.pon_dev || '').trim();
		} catch (e) {}
	}
	const fallbackMode = String(uciMode ?? '').trim().toLowerCase();
	const speeds = PON_MODE_SPEEDS[mode] || PON_MODE_SPEEDS[modeId] || PON_MODE_SPEEDS[fallbackMode];
	if (!speeds)
		return null;
	return { dev: netdev || String(uciDev || '').trim() || 'pon', down: speeds[0], up: speeds[1] };
}

function isPonDeviceName(name, ponDev) {
	if (!name)
		return false;
	const base = ponDev || 'pon';
	return name === base || name.startsWith(base + '.') || /^pon\d*(\.\d+)?$/.test(name);
}

function progressbar(value, max, byte) {
	const vn = parseInt(value) || 0;
	const mn = parseInt(max) || 100;
	const fv = byte ? String.format('%1024.2mB', value) : value;
	const fm = byte ? String.format('%1024.2mB', max) : max;
	const pc = Math.floor((100 / mn) * vn);

	return E('div', {
		'class': 'cbi-progressbar',
		'title': '%s / %s (%d%%)'.format(fv, fm, pc)
	}, E('div', { 'style': 'width:%.2f%%'.format(pc) }));
}

function renderbox(ifc, ipv6, dhcpv6_stats) {
	const dev = ifc.getL3Device();
	const active = (dev && ifc.getProtocol() != 'none');
	const addrs = (ipv6 ? ifc.getIP6Addrs() : ifc.getIPAddrs()) || [];
	const dnssrv = (ipv6 ? ifc.getDNS6Addrs() : ifc.getDNSAddrs()) || [];
	const expires = ifc.getExpiry();
	const uptime = ifc.getUptime();

	function addEntries(label, array) {
		return Array.isArray(array) ? array.flatMap((item) => [label, item]) : [label, null];
	}

	function addDhcpv6Stats() {
		if (ipv6 && ifc.getProtocol() === 'dhcpv6' && dev && dhcpv6_stats && dhcpv6_stats[dev.device]) {
			const arr = [];
			for (const [pkt_type, count] of Object.entries(dhcpv6_stats[dev.device]))
				arr.push(pkt_type.replace('dhcp_', _('DHCPv6') + ' '), `${count} ${_('pkts', 'packets, abbreviated')}`);
			return [_('DHCPv6 Statistics'), E('span', { 'class': 'cbi-tooltip-container'}, [
				'📊',
				E('span', { 'class': 'cbi-tooltip' }, ui.itemlist(E('span'), arr))
			])];
		}
		return ['', null];
	}

	return E('div', { class: 'ifacebox' }, [
		E('div', { class: 'ifacebox-head center ' + (active ? 'active' : '') },
			E('strong', ipv6 ? _('IPv6 Upstream') : _('IPv4 Upstream'))),
		E('div', { class: 'ifacebox-body left' }, [
			L.itemlist(E('span'), [
				_('Protocol'), ifc.getI18n() || E('em', _('Not connected')),
				...addEntries(_('Prefix Delegated'), ipv6 ? ifc.getIP6Prefixes?.() : null),
				...addEntries(_('Address'), addrs),
				_('Gateway'), ipv6 ? (ifc.getGateway6Addr() || '::') : (ifc.getGatewayAddr() || '0.0.0.0'),
				...addEntries(_('DNS'), dnssrv),
				_('Expires'), (expires != null && expires > -1) ? '%t'.format(expires) : null,
				_('Connected'), (uptime > 0) ? '%t'.format(uptime) : null,
				...addDhcpv6Stats(),
			]),
			E('div', {}, renderBadge(
				L.resource('icons/%s.svg').format(dev ? dev.getType() : 'ethernet_disabled'), null,
				_('Device'), dev ? dev.getI18n() : '-',
				_('MAC address'), dev?.getMAC())
			)
		])
	]);
}

return baseclass.extend({
	title: _('Network'),

	wanDevices(networks) {
		const lower = new Map(), devices = new Map();
		for (const net of networks) {
			const l3 = net.getL3Device(), l2 = net.getL2Device();
			if (l3 && l2 && l3.getName() != l2.getName())
				lower.set(l3.getName(), l2);
		}
		for (const net of networks) {
			let dev = net.getL2Device() || net.getL3Device();
			const seen = new Set();
			while (dev && !seen.has(dev.getName())) {
				seen.add(dev.getName());
				// Follow PPPoE and VLAN layers, but retain individual DSA ports.
				const parent = lower.get(dev.getName()) || (dev.getType() == 'vlan' ? dev.getParent() : null);
				if (!parent || seen.has(parent.getName()))
					break;
				dev = parent;
			}
			if (dev)
				devices.set(dev.getName(), dev);
		}
		return devices;
	},

	wanCapacity(devices, ponCap) {
		let down = 0, up = 0;
		for (const dev of devices.values()) {
			const name = dev.getName();
			if (ponCap && isPonDeviceName(name, ponCap.dev)) {
				down += ponCap.down;
				up += ponCap.up;
				continue;
			}
			const speed = Number(dev.getSpeed());
			const cap = Number.isFinite(speed) && speed > 0 && speed < 0xffffffff ? speed : 1000;
			down += cap;
			up += cap;
		}
		return [down || 1000, up || 1000];
	},

	bandwidthBar(value, capacity) {
		if (value != null)
			value = Number.isFinite(value) ? Math.max(0, value) : null;
		const percent = value != null ? Math.max(0, value / capacity * 100) : 0;
		return E('div', {
			'class': 'cbi-progressbar',
			'title': value != null
				? '%.2f Mbps / %s Gbps (%.1f%%)'.format(value, capacity / 1000, percent)
				: '- / %s Gbps'.format(capacity / 1000)
		}, E('div', { 'style': 'width:%.2f%%'.format(Math.min(100, percent)) }));
	},

	wanRates(devices, now) {
		const previous = this.wanSamples || new Map();
		const samples = new Map();
		let download = 0, upload = 0, ready = true;
		for (const dev of devices.values()) {
			const name = dev.getName();
			const sample = { rx: dev.getRXBytes(), tx: dev.getTXBytes(), time: now };
			const old = previous.get(name);
			samples.set(name, sample);
			if (!old || !Number.isFinite(sample.rx) || !Number.isFinite(sample.tx) ||
			    now <= old.time || sample.rx < old.rx || sample.tx < old.tx) {
				ready = false;
				continue;
			}
			// bytes / milliseconds * 8 / 1000 = decimal Mbps.
			download += (sample.rx - old.rx) * 8 / (now - old.time) / 1000;
			upload += (sample.tx - old.tx) * 8 / (now - old.time) / 1000;
		}
		this.wanSamples = samples;
		return ready && samples.size ? [download, upload] : [null, null];
	},

	load() {
		return Promise.all([
			fs.trimmed('/proc/sys/net/netfilter/nf_conntrack_count'),
			fs.trimmed('/proc/sys/net/netfilter/nf_conntrack_max'),
			network.getWANNetworks(),
			network.getWAN6Networks(),
			L.resolveDefault(callOdhcp6cStats(), {}),
			L.resolveDefault(callOnlineUsers(), {}),
			L.resolveDefault(callPonStatus(), null),
			L.resolveDefault(uci.load('pon'), null)
		]);
	},

	render([ct_count, ct_max, wan_nets, wan6_nets, dhcpv6_stats, onlineusers, pon_status]) {

		const devices = this.wanDevices([...wan_nets, ...wan6_nets]);
		const [download, upload] = this.wanRates(devices, performance.now());
		const ponCap = parsePonCapacity(pon_status, uci.get('pon', 'main', 'mode'), uci.get('pon', 'main', 'pon_dev'));
		const [downCapacity, upCapacity] = this.wanCapacity(devices, ponCap);
		const fields = [
			[_('Active Connections'), ct_max ? progressbar(ct_count, ct_max) : null],
			[_('Online Users'), onlineusers?.onlineusers],
			[_('Total upload bandwidth'), this.bandwidthBar(upload, upCapacity)],
			[_('Total download bandwidth'), this.bandwidthBar(download, downCapacity)]
		];
		const ctstatus = E('table', { 'class': 'table' }, fields.map(([label, value]) =>
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, label),
				E('td', { 'class': 'td left' }, value ?? '?')
			])));

		const netstatus = E('div', { 'class': 'network-status-table' });

		for (const wan_net of wan_nets)
			netstatus.appendChild(renderbox(wan_net, false));

		for (const wan6_net of wan6_nets)
			netstatus.appendChild(renderbox(wan6_net, true, dhcpv6_stats?.result));

		return E([
			netstatus,
			ctstatus
		]);
	}
});
