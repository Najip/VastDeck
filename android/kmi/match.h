/* SPDX-License-Identifier: GPL-2.0-only OR MIT */
/*
 * Whether a kernel release belongs to a GKI kernel family. Shared by the kernel
 * module (vastdeck.c) and its test (tests/android/kmi-match-test.c), so it uses
 * plain loops and nothing from either side's library. The includer provides
 * bool and size_t.
 */
#ifndef VD_MATCH_H
#define VD_MATCH_H

/* True when s starts with an Android branch and a dash: "android14-". */
static bool vd_is_branch(const char *s)
{
	static const char word[] = "android";
	size_t i, digits = 0;

	for (i = 0; word[i]; i++)
		if (s[i] != word[i])
			return false;
	for (; s[i] >= '0' && s[i] <= '9'; i++)
		digits++;
	return digits > 0 && s[i] == '-';
}

/*
 * True when the kernel release ("6.1.118-android14-11-g...") belongs to the family
 * ("android14-6.1"): it starts with the family's kernel version and a dot, and an
 * Android branch it names is the family's. A kernel built under a name of its own
 * ("6.1.176-Najip") names no branch, so its version decides.
 */
static bool vd_release_matches(const char *rel, const char *kmi)
{
	const char *dash = kmi, *ver;
	size_t taglen, i, j;

	while (*dash && *dash != '-')
		dash++;
	if (*dash != '-')
		return false;
	taglen = dash - kmi;
	ver = dash + 1;

	for (i = 0; ver[i]; i++)
		if (rel[i] != ver[i])
			return false;
	if (rel[i] != '.')
		return false;

	for (; rel[i]; i++) {
		if (rel[i] != '-' || !vd_is_branch(rel + i + 1))
			continue;
		for (j = 0; j < taglen && rel[i + 1 + j] == kmi[j]; j++)
			;
		return j == taglen && rel[i + 1 + j] == '-';
	}
	return true;
}

#endif
