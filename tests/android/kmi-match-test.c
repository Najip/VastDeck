// SPDX-License-Identifier: MIT
/*
 * The kernel module's family check (android/kmi/match.h), run as a normal
 * program. With no arguments it checks a table of kernel releases; with
 * "RELEASE FAMILY" it answers like the module would (exit 0: it stays loaded).
 * tests/android/module-scripts.sh builds and runs it.
 *
 *   cc -o kmi-match tests/android/kmi-match-test.c && ./kmi-match
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>

#include "../../android/kmi/match.h"

static const struct {
	const char *rel, *kmi;
	bool want;
} cases[] = {
	/* the family's own kernels */
	{ "6.1.118-android14-11-g8f1a2b3c4d5e", "android14-6.1", true },
	{ "5.10.209-android12-9-00001-gabcdef", "android12-5.10", true },
	{ "5.10.209-android13-4-gabc", "android13-5.10", true },
	{ "5.15.149-android13-8-gdeadbeef-ab12345", "android13-5.15", true },
	{ "6.6.50-android15-8-g1-4k", "android15-6.6", true },
	{ "6.12.23-android16-5-gabc", "android16-6.12", true },
	{ "6.18.2-android17-0-gabc", "android17-6.18", true },
	/* kernels built under a name of their own: the version decides */
	{ "6.1.176-Najip", "android14-6.1", true },
	{ "6.1.134-Wild+", "android14-6.1", true },
	{ "5.10.236-perf", "android12-5.10", true },
	{ "5.10.236-perf", "android13-5.10", true },
	{ "6.6.89", "android15-6.6", true },	/* no name added at all */
	{ "6.6", "android15-6.6", false },	/* no full version */
	/* another branch of the same version */
	{ "5.10.209-android13-4-gabc", "android12-5.10", false },
	{ "5.15.149-android14-11-gabc", "android13-5.15", false },
	/* another version */
	{ "6.12.23-android16-5-gabc", "android14-6.1", false },
	{ "6.1.118-android14-11-gabc", "android16-6.12", false },
	{ "6.18.2-Najip", "android14-6.1", false },
	/* older kernels */
	{ "4.19.191-26062022", "android12-5.10", false },
	{ "4.14.186-perf+", "android14-6.1", false },
	{ "5.4.210-qgki-g123", "android12-5.10", false },
	/* odd names */
	{ "6.1.118-android-14", "android14-6.1", true },	/* "android" without a number is no branch */
	{ "6.1.118-android141-x", "android14-6.1", false },
	{ "", "android14-6.1", false },
	{ "6.1.118-android14-11", "android14", false },	/* a family needs its version */
};

int main(int argc, char **argv)
{
	size_t i, bad = 0;

	if (argc == 3)
		return vd_release_matches(argv[1], argv[2]) ? 0 : 1;
	for (i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
		bool got = vd_release_matches(cases[i].rel, cases[i].kmi);

		if (got != cases[i].want) {
			printf("   FAIL %s for %s: %d\n", cases[i].rel, cases[i].kmi, got);
			bad++;
		}
	}
	printf("   %s  %zu kernel releases checked against their families\n", bad ? "FAIL" : "ok", i);
	return bad ? 1 : 0;
}
