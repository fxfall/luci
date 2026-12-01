#
# Copyright (C) 2008-2014 The LuCI Team <luci@lists.subsignal.org>
#
# This is free software, licensed under the Apache License, Version 2.0 .
#

include $(TOPDIR)/rules.mk

LUCI_TITLE:=LuCI Status Pages
LUCI_DEPENDS:=+rpcd-mod-luci +luci-base +libiwinfo +rpcd-mod-iwinfo +rpcd-mod-ucode +ucode +ucode-mod-fs

PKG_RELEASE:=31
PKG_BUILD_DEPENDS:=iwinfo
PKG_LICENSE:=Apache-2.0

define Package/luci-mod-status/conffiles
/etc/config/client_limits
endef

include ../../luci.mk

# call BuildPackage - OpenWrt buildroot signature

