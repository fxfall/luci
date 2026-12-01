'use strict';
'require baseclass';
'require rpc';
'require tools.statuscache as statuscache';

var callSystemInfo = rpc.declare({
	object: 'system',
	method: 'info'
});

function availableBar(label, value, total) {
	const maximum = Number(total);
	if (!Number.isFinite(maximum) || maximum <= 0)
		return String.format('%1024.2mB', value);
	const available = Math.min(maximum, Math.max(0, value));
	const percent = 100 * available / maximum;
	return E('div', {
		'class': 'cbi-progressbar',
		'role': 'progressbar',
		'aria-label': label,
		'aria-valuemin': 0,
		'aria-valuemax': maximum,
		'aria-valuenow': available,
		'title': '%s / %s (%d%%)'.format(
			String.format('%1024.2mB', available),
			String.format('%1024.2mB', maximum), Math.floor(percent))
	}, E('div', { 'style': 'width:%.2f%%'.format(percent) }));
}

return baseclass.extend({
	title: _('Memory'),

	load: function() {
		return L.resolveDefault(statuscache.get('system.info', callSystemInfo), {});
	},

	render: function(systeminfo) {
		var mem = L.isObject(systeminfo.memory) ? systeminfo.memory : {};
		var available = mem.available != null && Number.isFinite(Number(mem.available))
			? Number(mem.available)
			: mem.free != null && Number.isFinite(Number(mem.free))
				? Number(mem.free) + (Number(mem.buffered) || 0)
				: null;

		const fields = [[_('Total Available'), available, mem.total]];
		const swap = systeminfo.swap || {};
		if (Number(mem.cached) > 0)
			fields.push([_('Cached'), Number(mem.cached), mem.total]);
		if (Number(swap.total) > 0)
			fields.push([_('Swap free'), swap.free == null ? null : Number(swap.free), swap.total]);

		return E('table', { 'class': 'table' }, fields.map(([label, value, total]) =>
			E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, label),
				E('td', { 'class': 'td left' },
					Number.isFinite(value) ? availableBar(label, value, total) : '?')
			])));
	}
});
