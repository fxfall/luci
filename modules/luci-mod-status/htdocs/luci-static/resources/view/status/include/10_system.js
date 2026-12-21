'use strict';
'require baseclass';
'require rpc';
'require tools.statuscache as statuscache';
'require uci';


var callGetUnixtime = rpc.declare({
	object: 'luci',
	method: 'getUnixtime',
	expect: { result: 0 }
});

var callLuciVersion = rpc.declare({
	object: 'luci',
	method: 'getVersion'
});

var callSystemBoard = rpc.declare({
	object: 'system',
	method: 'board'
});

var callSystemInfo = rpc.declare({
	object: 'system',
	method: 'info'
});

var callCPUBench = rpc.declare({
	object: 'luci',
	method: 'getCPUBench'
});

var callCPUInfo = rpc.declare({
	object: 'luci',
	method: 'getCPUInfo'
});

var callCPUUsage = rpc.declare({
	object: 'luci',
	method: 'getCPUUsage'
});

var readZXFlows = rpc.declare({
	object: 'luci.client-traffic', method: 'summary', expect: { '': {} }
});

var readFlowSummary = rpc.declare({
	object: 'luci', method: 'getFlowOffloadSummary', expect: { '': {} }
});

function zxFlowSummary(counts) {
	if (!counts || (counts.hw == null && counts.sw == null))
		return '';
	var label = counts.label || 'NPU';
	return ', ' + label + ': ' + (counts.hw || 0) + ', Flow: ' + (counts.sw || 0);
}

return baseclass.extend({
	title: _('System'),

	load: function() {
		return Promise.all([
			L.resolveDefault(statuscache.get('system.board', callSystemBoard, 30000), {}),
			L.resolveDefault(statuscache.get('system.info', callSystemInfo), {}),
			L.resolveDefault(statuscache.get('luci.bench', callCPUBench, 30000), {}),
			L.resolveDefault(callCPUInfo(), {}),
			L.resolveDefault(callCPUUsage(), {}),
			L.resolveDefault(statuscache.get('luci.version', callLuciVersion, 30000), { revision: _('unknown version'), branch: 'LuCI' }),
			L.resolveDefault(callGetUnixtime(), 0),
			uci.load('system'),
			L.resolveDefault(readZXFlows(), {}).then(function(res) {
				if (res && (res.hw != null || res.sw != null))
					return res;
				return L.resolveDefault(readFlowSummary(), {});
			})
		]);
	},

	render: function(data) {
		var boardinfo   = data[0],
		    systeminfo  = data[1],
		    cpubench    = data[2],
		    cpuinfo     = data[3],
		    cpuusage    = data[4],
		    luciversion = data[5],
		    unixtime    = data[6],
		    flowdata    = data[8];

		const release = boardinfo.release || {};
		const firmware = [release.description, release.revision &&
			!release.description?.includes(release.revision) ? release.revision : null].filter(Boolean).join(' ');

		var datestr = null;

		if (unixtime) {
			var date = new Date(unixtime * 1000),
				zn = uci.get('system', '@system[0]', 'zonename')?.replaceAll(' ', '_') || 'UTC',
				ts = uci.get('system', '@system[0]', 'clock_timestyle') || 0,
				hc = uci.get('system', '@system[0]', 'clock_hourcycle') || 0;

			datestr = new Intl.DateTimeFormat(undefined, {
				dateStyle: 'medium',
				timeStyle: (ts == 0) ? 'long' : 'full',
				hourCycle: (hc == 0) ? undefined : hc,
				timeZone: zn
			}).format(date);
		}

		var fields = [
			_('Hostname'),         boardinfo.hostname,
			_('Model'),            boardinfo.model + cpubench.cpubench,
			_('Architecture'),     cpuinfo.cpuinfo || boardinfo.system,
			_('Target Platform'),  cpuinfo.target || (L.isObject(boardinfo.release) ? boardinfo.release.target : ''),
			_('Firmware Version'), [firmware, luciversion.branch].filter(Boolean).join(' / '),
			_('Kernel Version'),   boardinfo.kernel,
			_('Local Time'),       datestr,
			_('Uptime'),           systeminfo.uptime ? '%t'.format(systeminfo.uptime) : null,
			_('Load Average'),     Array.isArray(systeminfo.load) ? '%.2f, %.2f, %.2f'.format(
				systeminfo.load[0] / 65535.0,
				systeminfo.load[1] / 65535.0,
				systeminfo.load[2] / 65535.0
			) : null,
			_('CPU usage (%)'),    (cpuusage.cpuusage != null ? cpuusage.cpuusage : '?') + zxFlowSummary(flowdata)
		];

		var table = E('table', { 'class': 'table' });

		for (var i = 0; i < fields.length; i += 2) {
			table.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, [ fields[i] ]),
				E('td', { 'class': 'td left' }, [ (fields[i + 1] != null) ? fields[i + 1] : '?' ])
			]));
		}

		return table;
	}
});
