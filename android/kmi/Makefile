# Builds vastdeck.ko for one GKI kernel family inside its DDK image, for example:
#   make VD_KMI=android14-6.1        (KDIR, the compiler and ARCH come from the image)
#
# The module carries no BTF type data (CONFIG_DEBUG_INFO_BTF_MODULES= below): it has
# no use for it, and without it the phone's kernel has nothing to compare against its
# own build, which some kernels would refuse to load on a mismatch.
KDIR ?= $(KERNEL_SRC)
MDIR := $(realpath $(dir $(abspath $(lastword $(MAKEFILE_LIST)))))

all:
	$(MAKE) -C $(KDIR) M=$(MDIR) VD_KMI=$(VD_KMI) CONFIG_DEBUG_INFO_BTF_MODULES= modules

clean:
	$(MAKE) -C $(KDIR) M=$(MDIR) clean
