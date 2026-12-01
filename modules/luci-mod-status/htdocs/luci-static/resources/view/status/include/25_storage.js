'use strict';
'require baseclass';
'require rpc';
'require tools.statuscache as statuscache';

var callSystemInfo = rpc.declare({
	object: 'system',
	method: 'info'
});

function progressbar(value, max, byte) {
	var vn = parseInt(value) || 0,
	    mn = parseInt(max) || 100,
	    fv = byte ? String.format('%1024.2mB', value) : value,
	    fm = byte ? String.format('%1024.2mB', max) : max,
	    pc = Math.floor((100 / mn) * vn);

	return E('div', {
		'class': 'cbi-progressbar',
		'title': '%s / %s (%d%%)'.format(fv, fm, pc)
	}, E('div', { 'style': 'width:%.2f%%'.format(pc) }));
}

return baseclass.extend({
	title: _('Storage'),

	load: function() {
		return L.resolveDefault(statuscache.get('system.info', callSystemInfo), {});
	},

	render: function(systeminfo) {
		var root = L.isObject(systeminfo.root) ? systeminfo.root : {},
		    used = Number(root.used),
		    total = Number(root.total),
		    hasDisk = Number.isFinite(used) && Number.isFinite(total) && total > 0;

		return E('table', { 'class': 'table' }, E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': '33%' }, [ '/' ]),
			E('td', { 'class': 'td left' }, [
				hasDisk ? progressbar(used * 1024, total * 1024, true) : '?'
			])
		]));
	}
});
