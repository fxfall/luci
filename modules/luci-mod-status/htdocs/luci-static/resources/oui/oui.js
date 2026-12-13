/* SPDX-License-Identifier: GPL-2.0-only */
(function(window, document) {
	'use strict';
	if (window.luciOUI)
		return;

	var base = document.currentScript.src.replace(/[^/]*$/, '');
	var database, pending, devices = Object.create(null);

	function normalize(mac, allowLocal) {
		if (typeof mac !== 'string' || !/^(?:[\da-f]{12}|(?:[\da-f]{2}:){5}[\da-f]{2}|(?:[\da-f]{2}-){5}[\da-f]{2})$/i.test(mac))
			return null;
		mac = mac.replace(/[:-]/g, '').toUpperCase();
		// Neither locally administered (randomized) nor multicast addresses have a reliable OUI.
		var flags = parseInt(mac.slice(0, 2), 16);
		return (flags & 1) || (!allowLocal && (flags & 2)) ? null : mac;
	}

	function load() {
		if (!pending) {
			// One local request per page; failed requests are cached too, so polling never retries.
			pending = new Promise(function(resolve) {
				var xhr = new XMLHttpRequest();
				xhr.open('GET', base + 'vendors-d337209f8c00.json', true);
				xhr.timeout = 5000;
				xhr.onload = function() {
					try {
						if (xhr.status === 200) {
							var data = JSON.parse(xhr.responseText);
							if (Array.isArray(data.vendors) && data.prefixes && typeof data.prefixes === 'object')
								database = data;
						}
					} catch (e) { /* Leave the hostname unchanged on missing or invalid data. */ }
					resolve(database);
				};
				xhr.onerror = xhr.ontimeout = xhr.onabort = function() { resolve(null); };
				xhr.send();
			});
		}
		return pending;
	}

	var ZTE_OUIS = {
		'0019C6': 1, '002512': 1, '208986': 1, '34E0CF': 1,
		'4C09B4': 1, '54B80A': 1, '6C8B2F': 1, '789682': 1,
		'84742A': 1, '98F537': 1, 'B4A5EF': 1, 'C492D9': 1,
		'D47226': 1, 'DC028E': 1, 'E47723': 1, 'F86E0F': 1
	};

	function lookup(mac) {
		mac = normalize(mac);
		if (!mac)
			return null;
		if (devices[mac]?.vendor && database) {
			for (var v = 0; v < database.vendors.length; v++)
				if (database.vendors[v][0] === devices[mac].vendor)
					return database.vendors[v];
		}
		if (devices[mac]?.vendor === 'zte')
			return ['zte', 'ZTE'];
		if (database) {
			// The resident prefix map also caches misses without retaining every client's MAC.
			for (var i = 0, lengths = [9, 7, 6]; i < lengths.length; i++) {
				var prefix = mac.slice(0, lengths[i]);
				if (Object.prototype.hasOwnProperty.call(database.prefixes, prefix)) {
					var index = database.prefixes[prefix];
					return index == null ? null : database.vendors[index];
				}
			}
		}
		if (ZTE_OUIS[mac.slice(0, 6)])
			return ['zte', 'ZTE'];
		return null;
	}

	function resolveSync(mac, opts) {
		var o = (opts && typeof opts === 'object') ? opts : { fnos: opts === true };
		var unicast = normalize(mac, true);
		var configuredIcon = unicast && devices[unicast]?.icon;
		if (configuredIcon)
			return { src: base + configuredIcon + '.svg', slug: configuredIcon, title: configuredIcon, resolved: true };
		if (o.icon && /^[a-z0-9]+$/.test(o.icon))
			return { src: base + o.icon + '.svg', slug: o.icon, title: o.title || o.icon, resolved: true };
		if (unicast && (parseInt(unicast.slice(0, 2), 16) & 2))
			return { src: base + 'phone.svg', slug: 'phone', title: 'Private MAC', resolved: true };
		if (o.fnos === true)
			return { src: base + 'fnos.svg', slug: 'fnos', title: 'fnOS / FygoOS', resolved: true };
		var norm = normalize(mac);
		if (!norm) {
			var fb = o.isRouter ? 'router' : 'computer';
			return { src: base + fb + '.svg', slug: fb, title: o.title || (o.isRouter ? 'Mesh Router' : 'Unknown vendor'), resolved: true };
		}
		if (database) {
			var vendor = lookup(mac);
			if (vendor && /^[a-z0-9]+$/.test(vendor[0]))
				return { src: base + vendor[0] + '.svg', slug: vendor[0], title: vendor[1], resolved: true };
			var defSlug = o.isRouter ? 'router' : 'computer';
			return { src: base + defSlug + '.svg', slug: defSlug, title: o.title || (o.isRouter ? 'Mesh Router' : 'Unknown vendor'), resolved: true };
		}
		if (ZTE_OUIS[norm.slice(0, 6)])
			return { src: base + 'zte.svg', slug: 'zte', title: 'ZTE', resolved: true };
		return null;
	}

	function resolveIcon(mac, opts) {
		var fast = resolveSync(mac, opts);
		if (fast)
			return Promise.resolve(fast);
		return load().then(function() {
			return resolveSync(mac, opts) || { src: base + ((opts && opts.isRouter) ? 'router' : 'computer') + '.svg', slug: (opts && opts.isRouter) ? 'router' : 'computer', title: 'Unknown vendor', resolved: true };
		});
	}

	function decorate(node, mac, fnos) {
		if (node.querySelector('.luci-oui-icon'))
			return;
		var o = (fnos && typeof fnos === 'object') ? fnos : { fnos: fnos === true };
		var icon = document.createElement('img');
		icon.className = 'luci-oui-icon';
		icon.width = icon.height = 20;
		icon.alt = '';
		icon.style.cssText = 'display:inline-block;width:20px;height:20px;object-fit:contain;vertical-align:middle;margin-inline-end:6px;background:#fff;border-radius:3px;padding:2px;box-sizing:content-box';
		function fallback() {
			var fb = o.isRouter ? 'router' : 'computer';
			icon.title = o.isRouter ? 'Mesh Router' : 'Unknown vendor';
			icon.onerror = function() { icon.remove(); };
			icon.src = base + fb + '.svg';
		}
		fallback();
		node.insertBefore(icon, node.firstChild);
		resolveIcon(mac, o).then(function(res) {
			if (!res || !res.src)
				return;
			icon.title = res.title || res.slug;
			icon.onerror = fallback;
			icon.src = res.src;
		});
	}

	window.luciOUI = {
		base: base,
		decorate: decorate,
		resolve: resolveIcon,
		setDevices: function(sections) {
			devices = Object.create(null);
			(sections || []).forEach(function(section) {
				var mac = normalize(section.mac, true);
				if (!mac)
					return;
				// SR1010 extension: permit stable per-MAC icon overrides without probing clients.
				var device = {};
				if (typeof section.vendor === 'string' && /^[a-z0-9]+$/.test(section.vendor))
					device.vendor = section.vendor;
				if (['computer', 'phone', 'fnos', 'router', 'zte'].indexOf(section.icon) >= 0)
					device.icon = section.icon;
				if (device.vendor || device.icon)
					devices[mac] = device;
			});
		}
	};
})(window, document);
