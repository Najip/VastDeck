// SPDX-License-Identifier: GPL-2.0-only OR MIT
/*
 * VastDeck's kernel module.
 *
 * It does one thing: when loaded, it reads the running kernel's version, and only
 * when that is the GKI kernel family this file was built for (match.h) does it
 * stay loaded and leave /proc/vastdeck behind for the VastDeck program to find. It
 * holds no other code and touches nothing else.
 */
#include <linux/init.h>
#include <linux/module.h>
#include <linux/proc_fs.h>
#include <linux/seq_file.h>
#include <linux/types.h>
#include <linux/utsname.h>

#include "match.h"

#ifndef VD_KMI
#error "Build with VD_KMI set to the kernel family, for example android14-6.1"
#endif

static struct proc_dir_entry *vd_entry;

static int vd_show(struct seq_file *m, void *v)
{
	seq_puts(m, "vastdeck " VD_KMI "\n");
	return 0;
}

static int __init vd_init(void)
{
	if (!vd_release_matches(utsname()->release, VD_KMI))
		return -ENODEV;
	vd_entry = proc_create_single("vastdeck", 0444, NULL, vd_show);
	return vd_entry ? 0 : -ENOMEM;
}

static void __exit vd_exit(void)
{
	proc_remove(vd_entry);
}

module_init(vd_init);
module_exit(vd_exit);

MODULE_LICENSE("Dual MIT/GPL");
MODULE_AUTHOR("Najip Ali Munajat");
MODULE_DESCRIPTION("VastDeck");
