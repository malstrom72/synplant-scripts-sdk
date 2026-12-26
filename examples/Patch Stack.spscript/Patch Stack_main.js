// GUI engine for the Patch Stack generator.
//
// Live direct-edit: the panel builds a Layered stack patch from up to 3 source patches and writes it
// straight to the live patch via setElement. Discrete edits create undo steps before rebuilding;
// continuous knobs create one undo step per gesture. A stable stack patch id keeps edits smooth.
//
// Reconciliation: patch.identity changes from our own writes, host undo/redo, saves, loads, and main
// UI edits. We keep a bounded identity->slot-model history for every patch this panel writes during
// the current engine session. If host undo/redo returns to one of those identities, we restore the
// matching private model and stay in sync. A save of the stack and a change of only its level stay in
// sync too, and a panel without a stack of its own follows the loaded patch. Any other patch shows
// out-of-sync, because the slot model cannot be reconstructed from the generated patch.
//
// Vendors the grafting helpers from snippets/grafting.js. ES3 style.

if (!this.patchStack) {
	patchStack = {
		windowPosition: "",
		windowZOrder: "",
		slots: [
			{ path: null, dir: null, name: "", patch: null, enabled: true, level: 0.5, neutral: 0.5, branchIndex: -1, transpose: 0 },
			{ path: null, dir: null, name: "", patch: null, enabled: true, level: 0.5, neutral: 0.5, branchIndex: -1, transpose: 0 },
			{ path: null, dir: null, name: "", patch: null, enabled: true, level: 0.5, neutral: 0.5, branchIndex: -1, transpose: 0 }
		],
		mainIndex: 0,
		// While linked, a patch loaded into one layer goes into all three, and clearing clears all three. Each
		// layer keeps its own mute, level and transpose.
		linked: false,
		outputTrim: 0, // dB that the stack is turned up or down, see the loudness section
		// What the user changed on top of that, in dB: userLevel behind the soft clipper, by Synplant's Normalize
		// Volume, and userDrive ahead of it, by Synplant's volume slider.
		userLevel: 0,
		userDrive: 0,
		mainPatch: null, // the main layer's patch of the last build: userLevel and userDrive belong to it
		spread: 0.5,   // UI spread amount; maps to adj_pan 0.0..0.5
		detune: 0.0,   // UI detune: first half is atonality, second half adds layer pitch spread
		current: null, // built stack patch (also written live)
		mix: null, // what the stack in `current` was mixed from, see buildStack
		// True while the first layer only shows the patch that is loaded in Synplant: Synplant still holds that
		// patch as it was, and the stack in `current` is not measured. The first edit measures and writes it.
		borrowed: false,
		stackPatchId: null, // stable across the session so knob/level edits smooth instead of retriggering
		stackSeedId: null,
		lastPatchId: 0,
		livePatchId: 0, // latest patch.identity written by Patch Stack and matching the current slot model
		outOfSync: false, // true once the live patch has been changed outside the panel (undo/redo, load, main-UI edit)
		// identity -> slot-model snapshot for every patch this panel has written this session. Host undo/redo
		// restore the exact patch.identity we wrote, so on a returning identity we can restore the matching UI
		// instead of detaching. In-memory only: closing the window clears it.
		history: { },
		historyOrder: [ ] // insertion order of history keys, for bounded eviction (identities are monotonic)
	};
}

(function() {
	var me = this.patchStack;

	var SLOT_COUNT = 3;
	var HISTORY_LIMIT = 64; // bound the identity->snapshot reconciliation map (see me.history)
	// In Synplant's bulb at rotation 0, branch 6 renders at the TOP (12 o'clock); branch 0 is bottom.
	// Placement uses branch 0 for the single/center slot and branches 3/9 for left/right spread.
	var CENTER_BRANCH = 0;          // straight down / center pan
	var SIDE_BRANCHES = [ 3, 9 ];     // 9 o'clock (pans left), 3 o'clock (pans right)

	// --- vendored from snippets/grafting.js ---------------------------------------------------

	function calcBranchPitch(patch, branchIndex) {
		function branchToSector() {
			return (branchIndex + Math.round(patch.control.rotation * BRANCH_COUNT)) % BRANCH_COUNT;
		}
		switch (paramText("bulbMode", patch.control.bulbMode)) {
			case "standard": return branchToSector() / 12;
			case "velocity": return 0.0;
			case "ranges": return (branchToSector() - 6) / 2;
			case "layered": return 0.0;
		}
		return 0.0;
	}

	// `transposeOcts` (optional) transposes the grafted layer by that many OCTAVES; may be fractional.
	function graftPatchOntoBranch(targetPatch, sourcePatch, branchIndex, allowTargetRetune, transposeOcts) {
		function calcFilterCutoff(fltFreq, fltType) {
			var K = 5.358983848622458;
			var f = 20 * cube(1.46415888336127788924 * fltFreq - 0.46415888336127788924);
			if (fltType < 1 / 3 && f > K / 2) { f = lerp(K - (K * K / 4) / f, f, square(fltType * 3)); }
			return f;
		}
		function calcFilterFreq(cutoff, fltType) {
			var K = 5.358983848622458;
			if (fltType < 1 / 3 && cutoff > K / 2) {
				var b = Math.max(fltType * fltType, 1e-8);
				var a = (9 * b - 1);
				cutoff = (a * K + cutoff + Math.sqrt(cutoff * cutoff - (a * K * (K - 2 * cutoff)))) / (18 * b);
			}
			return (Math.cbrt(cutoff / 20) + 0.46415888336127788924) / 1.46415888336127788924;
		}
		function productLogApprox(x) {
			assert(x > 0);
			var log = Math.log, y = (x > Math.E ? log(x) - log(log(x)) : x / Math.E);
			y = y / (1 + y) * (1 + log(x / y));
			y = y / (1 + y) * (1 + log(x / y));
			return y / (1 + y) * (1 + log(x / y));
		}
		function rescaleTime(genome, timeModifier) {
			var INFINITE_ENV_TIME = 0.9 - 0.9 / 20000, MOD_SH_THRESHOLD = Math.log(20000 / 21) / Math.log(50000),
				VOL_FADE_STARTS_AT = 0.75, LN100 = Math.log(100), MIN_ENV_TIME = 0.02, MAX_ENV_TIME = 20;
			if (genome.env_time < INFINITE_ENV_TIME) {
				var normEnvTime = LN100 * (1 - genome.env_time / 0.9);
				genome.env_time = clamp((1 - productLogApprox(normEnvTime * Math.exp(normEnvTime - Math.LN2 * timeModifier))
						* (1 / LN100)) * 0.9, 0, 1);
			}
			var envLoopDelta = timeModifier * (0.8 * Math.LN2 / Math.log(MAX_ENV_TIME / MIN_ENV_TIME));
			genome.env_loop = clamp(Math.min(genome.env_loop, (timeModifier <= -0.00001 ? 0.8 : 1)) + envLoopDelta, 0, 1);
			if (genome.mod_sh >= MOD_SH_THRESHOLD) {
				genome.mod_sh = clamp(genome.mod_sh + timeModifier * (Math.LN2 / (10 * Math.log(5) + Math.log(256))), 0, 1);
			}
			var volFade = genome.vol_fade;
			if (volFade >= VOL_FADE_STARTS_AT + 0.00001) {
				var normVolFade = LN100 * scale(volFade, VOL_FADE_STARTS_AT, 1, 0, 1);
				genome.vol_fade = clamp(scale(productLogApprox(normVolFade * Math.exp(normVolFade - Math.LN2 * timeModifier))
						* (1 / LN100), 0, 1, VOL_FADE_STARTS_AT, 1), 0, 1);
			}
		}
		// --- Re-pitching -------------------------------------------------------------------------
		// Pitch offset (octaves) is split across genome.a_freq (the "A reference" gene, [0,1] over a
		// 6-octave span so ONE_OCTAVE = 1/6 in a_freq units), control.tuning (+/-1 octave) and
		// pitchAdjust (a whole-octave accumulator). retuneGenome shifts a genome by `retune` OCTAVES
		// while keeping its TIMBRE: it cancels the envelope + filter key-follow so it sounds the same,
		// just higher/lower. Full line-by-line annotation lives in snippets/grafting.js.
		function retuneGenome(genome, retune) {
			if (Math.abs(retune) < 1e-6) { return; }
			genome.a_freq += retune * ONE_OCTAVE;                       // shift the reference pitch...
			while (genome.a_freq > 1) { genome.a_freq -= ONE_OCTAVE; }  // ...wrap into [0,1] (safety net;
			while (genome.a_freq < 0) { genome.a_freq += ONE_OCTAVE; }  //    callers carry octaves elsewhere)
			// envelope key-follow: cancel the pitch-induced envelope speed change so timbre is preserved
			var envKF = square(Math.max(genome.env_kf - 0.5, 0) * 2) * 2;
			if (envKF !== 0) { rescaleTime(genome, -retune * envKF); }
			// filter key-follow: hold the cutoff's relative position when it doesn't fully track pitch
			var filterKF = clamp(genome.flt_kf * 2 - 0.5, 0, 1);
			if (filterKF !== 1) {
				genome.flt_freq = clamp(calcFilterFreq(calcFilterCutoff(genome.flt_freq, genome.flt_type)
						+ (filterKF - 1) * retune, genome.flt_type), 0, 1);
			}
		}
		function calcEffectiveBranchLength(patch, index) {
			var length = patch.branches[index].length;
			var wheelTarget = paramText("wheelTarget", patch.control.wheelTarget);
			if (wheelTarget === "growth +" || wheelTarget === "growth -") {
				length = lerp(length, (wheelTarget === "growth +" ? 1 : 0), patch.control.modWheel * patch.control.wheelScale);
			}
			return length;
		}
		function getRepresentativeBranchIndex(patch) {
			var sectorIndex = 0;
			switch (paramText("bulbMode", patch.control.bulbMode)) {
				case "standard":
				case "velocity": sectorIndex = 0; break;
				case "ranges": sectorIndex = 6; break;
				case "layered": {
					sectorIndex = 0;
					for (var i = 0; i < BRANCH_COUNT; ++i) {
						if (patch.layers[i].enabled >= 0.5) { sectorIndex = i; break; }
					}
					break;
				}
			}
			return (sectorIndex + BRANCH_COUNT - Math.round(patch.control.rotation * BRANCH_COUNT)) % BRANCH_COUNT;
		}

		var ONE_OCTAVE = 1 / (main.A_FREQ_MAX_PITCH - main.A_FREQ_MIN_PITCH);
		var targetLength = calcEffectiveBranchLength(targetPatch, branchIndex);
		if (targetLength < 0.01) { return { ok: false, reason: "branch-too-short" }; }

		var sourceBranchIndex = getRepresentativeBranchIndex(sourcePatch);
		var sourceVolume = toDecibel(calcVolumeGain(sourcePatch.control.volume));
		var targetVolume = toDecibel(calcVolumeGain(targetPatch.control.volume));
		var sourceBranch = sourcePatch.branches[sourceBranchIndex];
		var spawnedSourcePatch = spawnPatch(sourcePatch, sourceBranchIndex);
		// Align source to the branch's pitch, plus the optional per-layer transpose. Both are octave
		// offsets on the source genome, so they fold into one retune (no separate call). sourceRetune
		// (octaves) = source total pitch (pitchAdjust + tuning) - target's - branch positional pitch
		// (0 in layered) + transposeOcts (octaves, may be fractional). The while-loops + targetRetune
		// absorb octave overflow; that re-pitches the shared base but pitchAdjust compensates globally,
		// so only this layer moves. Full annotation in snippets/grafting.js.
		var sourceRetune = (spawnedSourcePatch.pitchAdjust + (spawnedSourcePatch.control.tuning * 2 - 1)
				- (targetPatch.pitchAdjust + (targetPatch.control.tuning * 2 - 1))
				- calcBranchPitch(targetPatch, branchIndex)
				+ (transposeOcts || 0));
		var targetRetune = 0;
		var sourceGenome = spawnedSourcePatch.genome;
		var targetGenome = targetPatch.genome;

		while (sourceGenome.a_freq + sourceRetune * ONE_OCTAVE < 0) { sourceRetune += 1; targetRetune += 1; }
		while (sourceGenome.a_freq + sourceRetune * ONE_OCTAVE > 1) { sourceRetune -= 1; targetRetune -= 1; }
		if (targetRetune !== 0 && !allowTargetRetune) {
			return { ok: false, reason: "target-retune-required", targetRetune: targetRetune };
		}

		retuneGenome(targetGenome, targetRetune);
		retuneGenome(sourceGenome, sourceRetune);
		targetPatch.pitchAdjust -= targetRetune;

		var sourceEffect = spawnedSourcePatch.control.effect * 2 - 1;
		var sourceWetAmount = sourceGenome.rvb_mix;
		if (sourceEffect >= 0) {
			sourceWetAmount = scale(sourceEffect, 0, 1, sourceWetAmount, 1);
		} else {
			sourceWetAmount = scale(sourceEffect, 0, -1, sourceWetAmount, 0);
		}
		// At either end of the target's effect range the mix gene has no influence, so the source's amount is kept.
		var targetEffect = targetPatch.control.effect * 2 - 1;
		if (1 - Math.abs(targetEffect) >= 1e-6) {
			if (targetEffect >= 0) {
				sourceWetAmount = (targetEffect - sourceWetAmount) / (targetEffect - 1);
			} else {
				sourceWetAmount = sourceWetAmount / (1 + targetEffect);
			}
		}
		sourceGenome.rvb_mix = clamp(sourceWetAmount, 0, 1);

		var explicit = [ ], allZero = true;
		for (var i = GROWABLE_GENE_COUNT; --i >= 0;) {
			var name = GENES[i].NAME;
			var v = (sourceGenome[name] - targetGenome[name]) / targetLength;
			explicit[i] = (Math.abs(v) < 1e-6 ? 0 : v);
			allZero = (allZero && explicit[i] === 0);
		}
		// Synplant 2.0.2 cannot open a saved patch with a morph of only zeros, so one gene gets a slope too small
		// to hear.
		if (allZero) {
			explicit[0] = 1e-6;
		}
		var targetBranch = targetPatch.branches[branchIndex];
		targetBranch.explicit = explicit;
		targetBranch.id = sourceBranch.id;
		targetBranch.volume = clamp(sourceBranch.volume + (sourceVolume - targetVolume) / 40, 0, 1);
		return { ok: true, targetRetune: targetRetune };
	}

	// --- helpers ------------------------------------------------------------------------------

	// Clone a loaded source patch before using it as the mutable stack base.
	function clonePatch(patch) { return unmarshal("patch", marshal("patch", patch, false)); }

	function freshSlot() {
		return { path: null, dir: null, name: "", patch: null, enabled: true, level: 0.5, neutral: 0.5, branchIndex: -1, transpose: 0 };
	}

	function listPatches(folder) {
		if (!folder) { return [ ]; }
		var slash = (folder.charAt(folder.length - 1) === DIR_SLASH ? "" : DIR_SLASH);
		var items = dir(folder, "synplant");
		var paths = [ ];
		for (var i = 0; i < items.length; ++i) {
			if (!items[i].isDirectory) { paths.push(folder + slash + items[i].name); }
		}
		paths.sort();
		return paths;
	}
	// Every patch below a folder, at any depth.
	function listPatchesDeep(folder) {
		var slash = (folder.charAt(folder.length - 1) === DIR_SLASH ? "" : DIR_SLASH);
		var paths = listPatches(folder);
		var folders = dir(folder, "/");
		for (var i = 0; i < folders.length; ++i) {
			paths = paths.concat(listPatchesDeep(folder + slash + folders[i].name));
		}
		return paths;
	}
	// The factory patches, or none when they are not installed. Synplant 2.0 installs them all in one "All"
	// folder, next to folders that hold the same patches by category, by creator and by package. A layer that
	// gets a patch from "All" stays there, so that its next random pick is again from every patch. Without
	// that folder, every patch below the factory folder counts.
	function listFactoryPatches() {
		function tryList(list, folder) {
			try {
				return list(folder);
			} catch (e) {
				return [ ];
			}
		}
		var root = DIRS.PATCHES + "Synplant Patches";
		var all = tryList(listPatches, root + DIR_SLASH + "All");
		return (all.length > 0 ? all : tryList(listPatchesDeep, root));
	}

	// --- patch menu ---------------------------------------------------------------------------
	// A click on a layer's name opens a menu: the patches in the folder of the layer's patch, then the factory
	// patches, then the file browser. A layer without a folder gets the factory patches at once. A folder is an
	// item that opens a menu of its own in place of the first. Each patch item carries the layer and the path in
	// one text, "<layer>:<path>". MENU_LIMIT keeps one menu within what the host can show.
	var MENU_LIMIT = 400, MENU_DEPTH = 3;
	var MENU_OPTIONS = { shortcuts: false, metaExpandCaptions: false };
	function byName(a, b) { return a.name.toUpperCase().localeCompare(b.name.toUpperCase()); }
	function menuEntries(index, folder, depth) {
		var slash = (folder.charAt(folder.length - 1) === DIR_SLASH ? "" : DIR_SLASH);
		var entries = [ ], i;
		if (depth > 0) {
			var folders = dir(folder, "/");
			folders.sort(byName);
			for (i = 0; i < folders.length; ++i) {
				var items = menuEntries(index, folder + slash + folders[i].name, depth - 1);
				if (items.length > 0) {
					entries.push([ folders[i].name, "popup", Object.assign({ items: items }, MENU_OPTIONS) ]);
				}
			}
		}
		var paths = listPatches(folder);
		for (i = 0; i < paths.length && i < MENU_LIMIT; ++i) {
			entries.push([ splitPath(paths[i])[1], "patchStack.slotPick", index + ":" + paths[i] ]);
		}
		return entries;
	}
	// The factory folder, or the one folder in it when that is all it holds, as Synplant 2 installs it.
	function factoryEntries(index) {
		var folder = DIRS.PATCHES + "Synplant Patches";
		var folders = dir(folder, "/");
		if (folders.length === 1 && listPatches(folder).length === 0) { folder += DIR_SLASH + folders[0].name; }
		return menuEntries(index, folder, MENU_DEPTH);
	}
	function patchMenu(index) {
		function attempt(list, a, b, c) {
			try {
				return list(a, b, c);
			} catch (e) {
				return [ ];
			}
		}
		var folder = me.slots[index].dir;
		var own = (folder ? attempt(menuEntries, index, folder, 0) : [ ]);
		var factory = attempt(factoryEntries, index);
		var groups = [ ];
		if (own.length > 0) { groups.push(composeNumbstrict(own, false, false)); }
		if (factory.length > 0) {
			groups.push(own.length === 0 ? composeNumbstrict(factory, false, false)
					: composeNumbstrict([ [ translate("Factory Patches"), "popup",
					Object.assign({ items: factory }, MENU_OPTIONS) ] ], false, false));
		}
		groups.push("{ " + composeNumbstrict(translate("Open Patch...")) + ', "patchStack.slotOpen", ' + index + " }");
		return "{ " + groups.join(", -, ") + " }";
	}
	// The layer and the path of a patch item. The host hands an item's text over in quotes.
	function pickOf(params) {
		var text = unescape(params);
		var colon = text.indexOf(":");
		return { index: +text.substring(0, colon), path: text.substring(colon + 1) };
	}

	// Gives the other layers the patch of this one. buildStack clones a layer's patch before changing it, so the
	// layers can share one patch object.
	function copySourceToOthers(index) {
		var source = me.slots[index];
		for (var i = 0; i < SLOT_COUNT; ++i) {
			if (i !== index) {
				me.slots[i].path = source.path;
				me.slots[i].dir = source.dir;
				me.slots[i].name = source.name;
				me.slots[i].patch = source.patch;
			}
		}
	}

	function loadIntoSlot(index, path) {
		var text = load(path);
		if (!isMarshaledFormat("patch", text)) { display("Not a Synplant patch:\n" + path, "error"); return false; }
		var patch = unmarshal("patch", text);
		var parts = splitPath(path);
		var slot = me.slots[index];
		slot.path = path;
		slot.dir = parts[0];
		slot.name = (patch.name && patch.name !== "") ? patch.name : parts[1];
		slot.patch = patch;
		slot.enabled = true;
		if (me.linked) { copySourceToOthers(index); }
		return true;
	}

	// A layer is live while it holds a patch and is not muted.
	function isLive(index) { return !!(me.slots[index].patch && me.slots[index].enabled); }
	function activeIndices() {
		var a = [ ];
		for (var i = 0; i < SLOT_COUNT; ++i) {
			if (isLive(i)) { a.push(i); }
		}
		return a;
	}
	// The layer the stack is built around: the chosen main layer while it is live, else the first live one.
	function centerIndexOf(active) { return isLive(me.mainIndex) ? me.mainIndex : active[0]; }
	function spreadToAdjPan(value) {
		return clamp(value, 0, 1) * 0.5;
	}
	function detuneToAtonality(value) {
		return Math.min(clamp(value, 0, 1), 0.5);
	}
	function detunePitchSpreadSemis(value) {
		return clamp((value - 0.5) * 2, 0, 1) * 0.5;
	}
	function detunePitchOffsetSemis(branchIndex, spreadSemis) {
		if (branchIndex === SIDE_BRANCHES[0]) { return -spreadSemis; }
		if (branchIndex === SIDE_BRANCHES[1]) { return spreadSemis; }
		return 0;
	}

	function computePlacement(active, centerIndex) {
		var pos = { };
		var n = active.length;
		if (n === 0) { return pos; }
		if (n === 1) { pos[active[0]] = CENTER_BRANCH; return pos; }
		var s = 0;
		for (var i = 0; i < n; ++i) {
			var idx = active[i];
			if (n >= 3 && idx === centerIndex) {
				pos[idx] = CENTER_BRANCH;
			} else {
				pos[idx] = SIDE_BRANCHES[s++];
			}
		}
		return pos;
	}

	// --- coined-name generator ----------------------------------------------------------------
	// Names the stack after its active sources. Layers that all hold one patch give that patch's name, followed
	// by "Stack" when more than one of them sounds. Different patches give one word each, title-cased: the first
	// significant word of the name that no earlier layer gave. Every rebuild names the stack again, so a manual
	// rename does not last.
	var NAME_STOP = { of: 1, the: 1, a: 1, an: 1, and: 1, in: 1, on: 1, to: 1, for: 1, with: 1, my: 1, by: 1, no: 1 };
	// The title of a patch name such as "Air Accordian (#slow #pad) [Solar Fields]": without the tags and the
	// author.
	function titleOf(name) {
		return ("" + name).replace(/\([^)]*#[^)]*\)/g, " ").replace(/\[[^\]]*\]\s*$/, "")
				.replace(/\s+/g, " ").replace(/^ | $/g, "");
	}
	function nameWords(title) {
		var words = title.replace(/#[^\s#]+/g, " ").split(/[^A-Za-z]+/), out = [ ];
		for (var i = 0; i < words.length; ++i) {
			var w = words[i];
			if (w.length >= 2 && !NAME_STOP.hasOwnProperty(w.toLowerCase())) {
				// Acronyms (FM, SH) stay as they are.
				out.push((w === w.toUpperCase() && w.length <= 3) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
			}
		}
		return out;
	}
	function coinName() {
		var names = [ ], seen = { }, liveCount = 0, i, k, key;
		for (i = 0; i < SLOT_COUNT; ++i) {
			if (!isLive(i)) { continue; }
			++liveCount;
			var name = titleOf(("" + me.slots[i].name).replace(/\.(synplant|synp)$/i, ""));
			key = "name " + name.toLowerCase();
			if (name !== "" && !seen[key]) { seen[key] = 1; names.push(name); }
		}
		if (names.length === 0) { return "Stack"; }
		if (names.length === 1) {
			return (liveCount > 1 && !/ Stack$/i.test(names[0])) ? names[0] + " Stack" : names[0];
		}
		var picks = [ ];
		for (i = 0; i < names.length; ++i) {
			var words = nameWords(names[i]);
			for (k = 0; k < words.length; ++k) {
				key = "word " + words[k].toLowerCase();
				if (!seen[key]) { seen[key] = 1; picks.push(words[k]); break; }
			}
		}
		return (picks.length === 0) ? "Stack" : picks.join(" ");
	}

	// --- build / live write -------------------------------------------------------------------

	function hasPatches() {
		for (var i = 0; i < SLOT_COUNT; ++i) {
			if (me.slots[i].patch) { return true; }
		}
		return false;
	}

	// --- loudness -----------------------------------------------------------------------------
	// Synplant's master volume sits ahead of its soft clipper, and the clip gene sets how hard the clipper is
	// driven, with a gain behind it that keeps the loudness. So the level of the stack is only ever changed with
	// rescaleVolumeAndClipAdjust, the helper of Synplant's main script that Normalize Volume uses: it moves the
	// volume and the clip gene together, which changes the level and keeps the distortion.
	//
	// The main layer alone is brought to 0 dB that way, as Normalize Volume would. The other layers are matched
	// to the main layer with their branch volumes, so that each measures as loud alone. The layers are never
	// measured together: Synplant evens out the level for the number of layers that sound by itself. All of this
	// takes the level knobs as 50%.
	//
	// slot.neutral is the branch volume a layer has with its knob at 50%, and me.outputTrim the change of level
	// in dB. Both belong to the slot model, so that a rebuild that does not measure, as for a knob drag, gives
	// the same patch.
	//
	// On top of that come me.userLevel and me.userDrive, which are never measured away. A change of the master
	// volume or the clip gene from outside the panel is taken over as these two, see adoptOutsideLevel. They
	// belong to the main layer's patch, and buildStack drops them when the stack is built around another one.
	var BRANCH_VOLUME_DB = 40;                   // the span of a branch volume of 0 to 1
	var MATCH_ROUNDS = 4;
	var MATCH_TOLERANCE_DB = 0.2;
	function branchVolume(index, level) { return clamp(me.slots[index].neutral + level - 0.5, 0, 1); }
	// The volume in dB of one C3 at full velocity, as Normalize Volume measures it, or null for silence.
	function measureVolume(patch) {
		var v = analyzePatchAudio(patch, 60, 127, 2, 2, false, true, 44100).volume;
		return (v > -60 && v < 60) ? v : null;
	}
	var hasLevelHelpers = (typeof rescaleVolumeAndClipAdjust === "function" && typeof calcVolumeGain === "function"
			&& typeof calcVolumeParam === "function" && typeof calcPreSoftClipGain === "function"
			&& typeof calcPostSoftClipGain === "function");
	function toDB(gain) { return 20 * Math.log(gain) / Math.LN10; }
	function fromDB(dB) { return Math.pow(10, dB / 20); }
	// The master volume and the clip gene for a change of `level` dB behind the clipper and `drive` dB ahead
	// of it. Without the helpers of Synplant's main script both are left as they are.
	function levelAndDrive(volume, clip, level, drive) {
		if (!hasLevelHelpers) { return [ volume, clip ]; }
		var result = (level !== 0 ? rescaleVolumeAndClipAdjust(volume, clip, fromDB(level)) : [ volume, clip ]);
		if (drive !== 0) { result[0] = clamp(calcVolumeParam(calcVolumeGain(result[0]) * fromDB(drive)), 0, 1); }
		return result;
	}
	// Writes the master volume, the clip gene and the branch volumes of the placed layers. A `level` overrides
	// the knobs and leaves out what the user changed, for measuring.
	function applyLoudness(stack, mix, level) {
		var measuring = (level !== undefined);
		var scaled = levelAndDrive(mix.volume, mix.clip, me.outputTrim + (measuring ? 0 : me.userLevel),
				(measuring ? 0 : me.userDrive));
		stack.control.volume = scaled[0];
		stack.genome.adj_clip = scaled[1];
		for (var i = 0; i < mix.placed.length; ++i) {
			var slot = me.slots[mix.placed[i]];
			stack.branches[slot.branchIndex].volume = branchVolume(mix.placed[i], level === undefined ? slot.level : level);
		}
	}
	// Measures each layer alone. `main` is the slot index of the main layer.
	function measureLoudness(stack, mix, main) {
		var i, k, v, target, matched = false;
		function solo(index) {
			var layer = stack.layers[me.slots[index].branchIndex];
			layer.enabled = 1;
			var volume = measureVolume(stack);
			layer.enabled = 0;
			return volume;
		}
		me.outputTrim = 0;
		for (i = 0; i < mix.placed.length; ++i) {
			k = mix.placed[i];
			me.slots[k].neutral = mix.refs[k];
			stack.layers[me.slots[k].branchIndex].enabled = 0;
		}
		applyLoudness(stack, mix, 0.5);
		target = solo(main);
		// Matched in rounds, since behind a clipper that is driven hard a layer's level follows its branch volume
		// by less than one to one.
		for (var round = 0; round < MATCH_ROUNDS && target !== null && !matched; ++round) {
			matched = true;
			for (i = 0; i < mix.placed.length; ++i) {
				k = mix.placed[i];
				v = (k !== main ? solo(k) : null);
				if (v !== null && Math.abs(target - v) > MATCH_TOLERANCE_DB) {
					me.slots[k].neutral = clamp(me.slots[k].neutral + (target - v) / BRANCH_VOLUME_DB, 0, 1);
					stack.branches[me.slots[k].branchIndex].volume = me.slots[k].neutral;
					matched = false;
				}
			}
		}
		for (i = 0; i < mix.placed.length; ++i) { stack.layers[me.slots[mix.placed[i]].branchIndex].enabled = 1; }
		if (target !== null) { me.outputTrim = -target; }
	}

	// True when `theirs` holds what `ours` holds, but for the top-level fields in `skip`. Numbers may differ by
	// what the engine's single precision takes away.
	function samePatch(ours, theirs, skip) {
		if (typeof ours === "number") {
			return typeof theirs === "number" && Math.abs(ours - theirs) <= 1e-5 * Math.max(1, Math.abs(ours));
		}
		if (ours === null || typeof ours !== "object") { return ours === theirs; }
		if (theirs === null || typeof theirs !== "object") { return false; }
		for (var key in ours) {
			if (ours.hasOwnProperty(key) && !(skip && skip.hasOwnProperty(key)) && !samePatch(ours[key], theirs[key])) {
				return false;
			}
		}
		return true;
	}
	// The mod wheel is played and not edited: a patch that differs from the stack only in its wheel is still the
	// stack. Takes over the position of the wheel, or returns false for any other patch.
	function followWheel(patch) {
		if (!me.current || patch.control.modWheel === me.current.control.modWheel) {
			return false;
		}
		var wheel = me.current.control.modWheel;
		me.current.control.modWheel = patch.control.modWheel;
		// `id` is the identity of the patch in the host, which changes with every write.
		if (samePatch(me.current, patch, { id: 1, modified: 1 })) {
			return true;
		}
		me.current.control.modWheel = wheel;
		return false;
	}
	// A patch from outside the panel that differs from the stack only in its master volume and clip gene is the
	// stack at another level: Synplant's volume slider or its Normalize Volume was used. The change is split
	// into userLevel and userDrive, so that the next rebuild writes the same patch. The wheel may have moved at
	// the same time. Returns false for any other patch.
	function adoptOutsideLevel(patch) {
		if (!hasLevelHelpers || !me.current || !me.mix) { return false; }
		var volume = patch.control.volume, clip = patch.genome.adj_clip, wheel = patch.control.modWheel;
		patch.control.volume = me.current.control.volume;
		patch.genome.adj_clip = me.current.genome.adj_clip;
		patch.control.modWheel = me.current.control.modWheel;
		var same = samePatch(me.current, patch, { id: 1, modified: 1, name: 1, path: 1 });
		patch.control.volume = volume;
		patch.genome.adj_clip = clip;
		patch.control.modWheel = wheel;
		if (!same) { return false; }
		var base = levelAndDrive(me.mix.volume, me.mix.clip, me.outputTrim, 0);
		var basePre = calcPreSoftClipGain(base[1]), pre = calcPreSoftClipGain(clip);
		var baseGain = calcVolumeGain(base[0]), gain = calcVolumeGain(volume);
		if (!(baseGain > 0 && gain > 0)) { return false; }
		me.userLevel = toDB(calcPostSoftClipGain(pre) / calcPostSoftClipGain(basePre));
		me.userDrive = toDB(gain * pre / (baseGain * basePre));
		me.current.control.volume = volume;
		me.current.genome.adj_clip = clip;
		me.current.control.modWheel = wheel;
		return true;
	}

	// An empty panel shows the patch that is loaded in Synplant, unless it is the silent stack this panel wrote
	// when its last layer was cleared.
	function canBorrowLive() { return me.stackPatchId == null || getElement("patch").patchId !== me.stackPatchId; }
	// Empties the layers and gives the first one the patch that is loaded in Synplant. The layer remembers the
	// file for its folder, but its patch must not carry the path: the stack is built from it, and saving the
	// stack would then write over the file.
	function takeLivePatch() {
		var patch = getElement("patch");
		var path = (patch.path ? patch.path : null);
		var parts = (path ? splitPath(path) : null);
		delete patch.path;
		for (var i = 0; i < SLOT_COUNT; ++i) { me.slots[i] = freshSlot(); }
		var slot = me.slots[0];
		slot.path = path;
		slot.dir = (parts ? parts[0] : null);
		slot.name = (patch.name && patch.name !== "") ? patch.name : (parts ? parts[1] : "Patch");
		slot.patch = patch;
		me.mainIndex = 0;
		me.userLevel = 0;
		me.userDrive = 0;
		if (me.linked) { copySourceToOthers(0); }
	}
	// A panel without a stack of its own shows the patch that is loaded in Synplant.
	function followsLive() { return me.borrowed || (!me.current && !hasPatches()); }
	// Shows the patch that is loaded in Synplant as the first layer without changing it. The stack is built for
	// the layer's position, but not measured: this runs for every change the user makes to the patch in
	// Synplant, and measuring is what takes time. It is remembered under the identity of the loaded patch, so
	// that undoing the first edit comes back here. A loaded patch that was shown before needs no memory: coming
	// back to it shows it again.
	function borrowLivePatch() {
		var id = getElementId("patch");
		if (me.borrowed) { forgetHistory(me.livePatchId); }
		takeLivePatch();
		buildStack(false);
		me.borrowed = true;
		me.livePatchId = id;
		me.lastPatchId = id;
		me.outOfSync = false;
		recordHistory(id);
		liveIsKept = true;
	}

	// `measure` is true for an edit that changes which patches sound, and for the first edit of a stack that
	// only showed the loaded patch. A knob drag and a restored model reuse the last measurement.
	function buildStack(measure) {
		var b;
		for (var i = 0; i < SLOT_COUNT; ++i) { me.slots[i].branchIndex = -1; }
		var active = activeIndices();
		// With no live layer the stack this panel wrote stays, with every layer off, so that the patch goes silent
		// when its last layer is muted or cleared.
		if (active.length === 0) {
			if (me.current) {
				for (b = 0; b < BRANCH_COUNT; ++b) { me.current.layers[b].enabled = 0; }
				me.current.name = coinName();
			}
			return;
		}

		// A main layer that was cleared hands the role over for good to the layer that takes its place.
		if (!me.slots[me.mainIndex].patch) { me.mainIndex = active[0]; }
		var centerIndex = centerIndexOf(active);
		var base = clonePatch(me.slots[centerIndex].patch);
		// What a measurement starts from: the placed slots, the branch volume the graft gave each of them (refs, by
		// slot index) and the main layer's master volume and clip gene.
		var mix = { placed: [ ], refs: [ ], volume: base.control.volume, clip: base.genome.adj_clip };
		me.mix = mix;
		if (measure && me.slots[centerIndex].patch !== me.mainPatch) {
			me.userLevel = 0;
			me.userDrive = 0;
		}
		me.mainPatch = me.slots[centerIndex].patch;
		// A stack is a new Synplant 2 patch, also when its main layer is a Synplant 1 patch.
		base.legacyMode = false;
		base.control.bulbMode = paramValue("bulbMode", "layered");
		base.control.wheelTarget = paramValue("wheelTarget", "growth -");
		// The wheel shortens every branch here. A main patch that carries a raised wheel would leave the branches
		// too short to graft a layer onto, so the stack starts with the wheel down.
		base.control.modWheel = 0.0;
		base.control.atonality = detuneToAtonality(me.detune);
		base.control.rotation = 0.0;
		base.genome.adj_pan = spreadToAdjPan(me.spread);
		for (b = 0; b < BRANCH_COUNT; ++b) { base.layers[b].enabled = 0; }

		var pos = computePlacement(active, centerIndex);
		var pitchSpreadSemis = detunePitchSpreadSemis(me.detune);
		for (var k = 0; k < active.length; ++k) {
			var idx = active[k];
			var branchIndex = pos[idx];
			base.branches[branchIndex].length = 1.0;
			// slot.transpose and detune pitch spread are semitones; the graft wants octaves.
			var pitchOffsetSemis = me.slots[idx].transpose + detunePitchOffsetSemis(branchIndex, pitchSpreadSemis);
			var result = graftPatchOntoBranch(base, me.slots[idx].patch, branchIndex, true, pitchOffsetSemis / 12);
			if (result.ok) {
				base.layers[branchIndex].enabled = 1;
				me.slots[idx].branchIndex = branchIndex;
				mix.placed.push(idx);
				mix.refs[idx] = base.branches[branchIndex].volume;
			}
		}
		// Stable identity across rebuilds so edits (knobs, levels, layer swaps) are smoothed by the audio
		// engine rather than retriggering held notes. A null/changing patchId is read as a brand-new
		// patch and retriggers; the stable stack id keeps the live patch updating in place.
		if (me.stackPatchId == null) {
			me.stackPatchId = random.integer();
			me.stackSeedId = random.integer();
		}
		base.patchId = me.stackPatchId;
		base.seedId = me.stackSeedId;
		base.name = coinName();
		// Measured last, so that the patch measured is the patch written.
		if (mix.placed.length > 0) {
			if (measure) {
				measureLoudness(base, mix, me.slots[centerIndex].branchIndex >= 0 ? centerIndex : mix.placed[0]);
			}
			applyLoudness(base, mix);
		}
		// A stack that is in Synplant already keeps the wheel where it is.
		if (me.current && !me.borrowed && !me.outOfSync) {
			base.control.modWheel = getParam("modWheel");
		}
		me.current = base;
	}

	// --- reconciliation snapshots -------------------------------------------------------------
	// Capture the slot model that produced the current stack, keyed later by the written patch identity.
	// The slot copies are shallow and share slot.patch: buildStack clones the patch it changes, so a loaded
	// source patch is never mutated, and the snapshot stays cheap.
	function snapshotState() {
		var slots = [ ];
		for (var i = 0; i < SLOT_COUNT; ++i) { slots.push(Object.assign({ }, me.slots[i])); }
		// A stack that was saved carries the name and the path of its file until the next rebuild.
		var file = ((me.current && me.current.path) ? { path: me.current.path, name: me.current.name } : null);
		return { slots: slots, mainIndex: me.mainIndex, linked: me.linked, outputTrim: me.outputTrim,
			userLevel: me.userLevel, userDrive: me.userDrive, mainPatch: me.mainPatch, borrowed: me.borrowed,
			spread: me.spread, detune: me.detune,
			stackPatchId: me.stackPatchId, stackSeedId: me.stackSeedId, file: file };
	}
	// Restore a snapshot into the live model and rebuild what later edits need: the placement and me.mix. Does
	// NOT setElement: the host already holds the restored patch.
	function restoreState(snap) {
		for (var i = 0; i < SLOT_COUNT; ++i) { Object.assign(me.slots[i], snap.slots[i]); }
		me.mainIndex = snap.mainIndex;
		me.linked = snap.linked;
		me.outputTrim = snap.outputTrim;
		me.userLevel = snap.userLevel;
		me.userDrive = snap.userDrive;
		me.mainPatch = snap.mainPatch;
		me.borrowed = snap.borrowed;
		me.spread = snap.spread;
		me.detune = snap.detune;
		me.stackPatchId = snap.stackPatchId;
		me.stackSeedId = snap.stackSeedId;
		buildStack();
		// A rebuilt layer can differ slightly from the one in Synplant, which would look like a change from outside.
		if (me.current && !me.borrowed) {
			me.current = getElement("patch");
		}
		if (snap.file && me.current) {
			me.current.path = snap.file.path;
			me.current.name = snap.file.name;
		}
		releaseEmptyStack();
	}
	// Memoize the current slot model under a written identity, evicting the oldest when the map is full.
	function recordHistory(id) {
		if (me.history[id] === undefined) { me.historyOrder.push(id); }
		me.history[id] = snapshotState();
		while (me.historyOrder.length > HISTORY_LIMIT) {
			var old = me.historyOrder.shift();
			if (old !== id) { delete me.history[old]; }
		}
	}

	// A knob that writes nothing changes the model of the live patch, so undoing a later edit must bring back the
	// knob as it was then.
	function updateSnapshot() {
		if (me.history[me.livePatchId] !== undefined) { recordHistory(me.livePatchId); }
	}

	function forgetHistory(id) {
		if (me.history[id] === undefined) { return; }
		delete me.history[id];
		for (var i = me.historyOrder.length; --i >= 0;) {
			if (me.historyOrder[i] === id) { me.historyOrder.splice(i, 1); break; }
		}
	}

	// Undo and redo can only return to a patch that was live when an undo step was saved or when undo was
	// pressed. liveIsKept is true while the live patch may be such a patch: an undo step was saved, or the host
	// brought the patch back, since the last write.
	var liveIsKept = true;
	function checkpoint(description) { saveUndo(translate(description)); liveIsKept = true; }

	// Write the current stack to the live patch in place (stable id => smooth, no retrigger).
	// setElement copies our object into the engine, so me.current stays ours.
	// A write of a knob drag after its first replaces a patch that undo cannot return to, so that patch's
	// snapshot is dropped and a long drag cannot push the patch from before the drag out of the history.
	// Without a stack nothing is written, and only the snapshot of the live patch is updated.
	function writeLive() {
		if (!me.current) {
			updateSnapshot();
		} else {
			if (!liveIsKept) { forgetHistory(me.livePatchId); }
			me.current.modified = true;
			me.borrowed = false;
			me.livePatchId = setElement("patch", me.current);
			me.lastPatchId = me.livePatchId;
			me.outOfSync = false;
			recordHistory(me.livePatchId);
			liveIsKept = false;
		}
	}

	// With every layer cleared there is no stack to own: the silent patch is written, then let go, so that a
	// patch the user loads next is not reported as out of sync. What the user changed of its level goes with it.
	function releaseEmptyStack() {
		if (!hasPatches()) {
			me.current = null;
			me.borrowed = false;
			me.userLevel = 0;
			me.userDrive = 0;
		}
	}

	// One undo step + rebuild + live write, for discrete structural edits.
	function commit(description) {
		checkpoint(description);
		buildStack(true);
		writeLive();
		releaseEmptyStack();
	}

	// Saves one undo step for each drag of a knob: `knob` is the GUI variable, whose touch clears savedUndo. Without a
	// stack a knob writes nothing, so there is nothing to undo.
	function beginKnobWrite(knob, description) {
		if (me.current && !knob.savedUndo) { checkpoint(description); knob.savedUndo = true; }
	}

	// --- variable setters ---------------------------------------------------------------------
	// Setters normalize GUI input into persistent state, then either patch the live stack directly or
	// rebuild when grafting input changes. Knob undo checkpoints are created once per gesture by *Var.
	// A stack that only showed the loaded patch is not measured yet (me.borrowed), so its first edit measures.

	function setLevel(knob, value) {
		var slot = me.slots[knob.i];
		var level = clamp(+value, 0, 1);
		if (!(level >= 0 && level <= 1)) { level = 0.5; }
		slot.level = level;
		// The knob of a layer that does not sound writes nothing, so it neither saves an undo step nor measures.
		if (slot.branchIndex < 0) { updateSnapshot(); return; }
		beginKnobWrite(knob, "Patch Stack: layer level");
		if (me.borrowed) { buildStack(true); }
		me.current.branches[slot.branchIndex].volume = branchVolume(knob.i, level);
		writeLive();
	}
	function setTranspose(index, value) {
		// Cushy may pass knob values as strings. Coerce explicitly for compatibility with the public
		// Synplant/NuXJS runtime, where Math.round string coercion is unreliable.
		var transpose = Math.round(+value);
		if (!(transpose >= -24 && transpose <= 24)) { transpose = 0; }
		me.slots[index].transpose = clamp(transpose, -24, 24);
		buildStack(me.borrowed); writeLive();   // transpose feeds the graft, so the stack must be rebuilt
	}
	function setSpread(value) {
		var spread = clamp(+value, 0, 1);
		if (!(spread >= 0 && spread <= 1)) { spread = 0.5; }
		me.spread = spread;
		if (me.borrowed) { buildStack(true); }
		if (me.current) { me.current.genome.adj_pan = spreadToAdjPan(spread); }
		writeLive();
	}
	function setDetune(value) {
		var detune = clamp(+value, 0, 1);
		if (!(detune >= 0 && detune <= 1)) { detune = 0.0; }
		me.detune = detune;
		if (me.current) { buildStack(me.borrowed); }
		writeLive();
	}
	function setEnabled(index, value) {
		me.slots[index].enabled = (value >= 0.5);
		commit(value >= 0.5 ? "Patch Stack: enable layer" : "Patch Stack: mute layer");
	}
	function setMainIndex(index, value) {
		if (value >= 0.5 && me.mainIndex !== index) { me.mainIndex = index; commit("Patch Stack: set main layer"); }
	}

	// --- GUI variable objects (get/set), mirror Four Knobs' pattern ---------------------------

	// Live-edit pattern (cf. Synplant2_branchVolumeSliders.js): get reads the model, set creates one
	// undo checkpoint per gesture (touch resets the flag at gesture start) then writes the live patch.
	var LevelVar = createClass({ constructor: function(i) { this.i = i; this.savedUndo = false; },
		get: function() { return me.slots[this.i].level; },
		set: function(v) { setLevel(this, v); },
		touch: function() { this.savedUndo = false; } });
	var TransposeVar = createClass({ constructor: function(i) { this.i = i; this.savedUndo = false; },
		get: function() { return me.slots[this.i].transpose; },
		set: function(v) { beginKnobWrite(this, "Patch Stack: transpose"); setTranspose(this.i, v); },
		touch: function() { this.savedUndo = false; } });
	var TransposeTextVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() { var t = me.slots[this.i].transpose; return (t > 0 ? "+" + t : "" + t); },
		set: function() { } });
	var LevelTextVar = createClass({ constructor: function(i) { this.i = i; },
		// Keep unary + for the public Synplant/NuXJS runtime, where Math.round string coercion is unreliable.
		get: function() { return Math.round((+me.slots[this.i].level) * 100) + "%"; },
		set: function() { } });
	// The number of layers that sound in a patch. The graft uses the first of them.
	function countLayers(patch) {
		if (paramText("bulbMode", patch.control.bulbMode) !== "layered") { return 1; }
		var count = 0;
		for (var b = 0; b < BRANCH_COUNT; ++b) { if (patch.layers[b].enabled >= 0.5) { ++count; } }
		return count;
	}
	// A patch name is shown as its title and its author. The views poll these texts, so each layer keeps them
	// until its patch changes.
	var labels = [ ];
	function labelOf(index) {
		var slot = me.slots[index];
		if (!labels[index] || labels[index].patch !== slot.patch) {
			var author = /\[([^\]]*)\]\s*$/.exec(slot.name);
			var title = titleOf(slot.name);
			labels[index] = { patch: slot.patch, title: (title !== "" ? title : slot.name),
				author: (author ? author[1] : ""), layers: countLayers(slot.patch) };
		}
		return labels[index];
	}
	function isLayered(index) { return !!me.slots[index].patch && labelOf(index).layers > 1; }
	var NameVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() { return me.slots[this.i].patch ? labelOf(this.i).title : "Empty"; },
		set: function() { } });
	// The author has less room on the card of a layered patch, so there is one view for each kind of patch.
	var AuthorVar = createClass({ constructor: function(i, layered) { this.i = i; this.layered = layered; },
		get: function() {
			return (me.slots[this.i].patch && isLayered(this.i) === this.layered) ? labelOf(this.i).author : "";
		},
		set: function() { } });
	// "1" while the layer is live, for the drawings, and "true" while it is not, for the veil that dims it.
	var LiveVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() { return isLive(this.i) ? "1" : "0"; },
		set: function() { } });
	var DimmedVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() { return isLive(this.i) ? "false" : "true"; },
		set: function() { } });
	// "true" while the layers are linked, for the line that joins them.
	var LinkedVar = createClass({
		get: function() { return me.linked ? "true" : "false"; },
		set: function() { } });
	var AnyLiveVar = createClass({
		get: function() { return (activeIndices().length > 0) ? "1" : "0"; },
		set: function() { } });
	function positionText(index) {
		if (!me.slots[index].enabled) { return "muted"; }
		switch (me.slots[index].branchIndex) {
			case CENTER_BRANCH: return "center";
			case SIDE_BRANCHES[0]: return "hard left";
			case SIDE_BRANCHES[1]: return "hard right";
		}
		return "";
	}
	// A layered patch that is only shown still plays all its layers in Synplant.
	var PositionVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() {
			if (!me.slots[this.i].patch) { return "Open a patch or roll the dice"; }
			if (!isLayered(this.i)) { return positionText(this.i); }
			var layers = labelOf(this.i).layers;
			return me.borrowed ? "plays all " + layers + " layers"
					: positionText(this.i) + " \u00b7 1 of " + layers + " layers";
		},
		set: function() { } });
	var NameHintVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() {
			if (!isLayered(this.i)) { return "Click to choose a patch for this layer"; }
			var layers = labelOf(this.i).layers;
			return me.borrowed ? "All " + layers + " layers play until you change something, then only the first"
					: "Has " + layers + " layers, only the first is used - click to choose another patch";
		},
		set: function() { } });
	var SpreadVar = createClass({ constructor: function() { this.savedUndo = false; },
		get: function() { return me.spread; },
		set: function(v) { beginKnobWrite(this, "Patch Stack: pan"); setSpread(v); },
		touch: function() { this.savedUndo = false; } });
	var DetuneVar = createClass({ constructor: function() { this.savedUndo = false; },
		get: function() { return me.detune; },
		set: function(v) { beginKnobWrite(this, "Patch Stack: detune"); setDetune(v); },
		touch: function() { this.savedUndo = false; } });
	// Read-only % readouts for the global knobs, so they match the layer knobs' readouts.
	// Keep unary + for the public Synplant/NuXJS runtime, where Math.round string coercion is unreliable.
	var SpreadTextVar = createClass({
		get: function() { return Math.round((+me.spread) * 100) + "%"; },
		set: function() { } });
	var DetuneTextVar = createClass({
		get: function() { return Math.round((+me.detune) * 100) + "%"; },
		set: function() { } });

	// Bulb diagram: `bulb.ivg` draws the dial and reads one colour and one layer number for each position
	// through `bindings:`. A position gives the colour and the 1-based number of the live layer there, or
	// transparent and 0 when there is none, so muted layers vanish.
	var BULB_COLORS = [ "#1cb89b", "#e78a3c", "#c75f95" ];  // Petrol layer trio (matches the slot badges)
	var BULB_TRANSPARENT = "#00000000";
	function slotAtBranch(branch) {
		for (var i = 0; i < SLOT_COUNT; i++) {
			var slot = me.slots[i];
			if (isLive(i) && slot.branchIndex === branch) { return i; }
		}
		return -1;
	}
	var BulbColorVar = createClass({ constructor: function(branch) { this.branch = branch; },
		get: function() { var i = slotAtBranch(this.branch); return (i >= 0) ? BULB_COLORS[i] : BULB_TRANSPARENT; },
		set: function() { } });
	var BulbNumVar = createClass({ constructor: function(branch) { this.branch = branch; },
		// 0 = none (IVG guards on > 0)
		get: function() { var i = slotAtBranch(this.branch); return (i >= 0) ? ("" + (i + 1)) : "0"; },
		set: function() { } });

	// Drives the out-of-sync overlay's group `visibility:` ("true"/"false"). When true the overlay's
	// nop `click` view swallows every click so the locked controls underneath can't clobber the live
	// patch, and the two buttons drawn on top of it stay hittable.
	var OutOfSyncVar = createClass({
		get: function() { return me.outOfSync ? "true" : "false"; },
		set: function() { } });

	var NameMenuVar = createClass({ constructor: function(i) { this.i = i; },
		get: function() { return patchMenu(this.i); },
		set: function() { } });

	// --- first-use rights notice --------------------------------------------------------------
	// Shown once, app-wide: persisted via a preferences.* Cushy variable (survives reloads AND app
	// restarts, unlike the in-memory script state), so it appears the first time Patch Stack is opened
	// and never again.
	var NOTICE_PREF_KEY = "preferences.patchStack.noticeSeen";
	var NOTICE_TEXT = "Patch Stack builds a new patch by layering up to three existing ones.\n\n"
		+ "The result is a derivative of its source patches. If you share or sell it, make sure you "
		+ "have the right to redistribute the sounds you started from, and credit the original creators "
		+ "where it's due.";

	// --- public interface (actions + variables referenced by the .cushy) ----------------------

	Object.assign(me, {
		// Opening must not clobber the live patch; the first edit writes it. On first-ever use, show the
		// one-time derivative-works notice (persisted app-wide, so once, not per session). A panel that opens
		// without a stack of its own shows the loaded patch as its first layer.
		initGUI: function(params) {
			if (getCushyVariable(NOTICE_PREF_KEY) !== "true") {
				display(NOTICE_TEXT);
				setCushyVariable(NOTICE_PREF_KEY, "true");
			}
			var shown = (me.borrowed && getElementId("patch") === me.livePatchId);
			if (followsLive() && !shown && canBorrowLive()) { borrowLivePatch(); }
		},
		// Fires on `onChanged: patch.identity`. Our own setElement writes echo back through here, but
		// writeLive already stored that id in lastPatchId, so they match and no-op. An identity in our history
		// restores its slot model, and a save or a change of only the wheel or the level is taken over. With any
		// other patch a panel without a stack of its own follows it, and one with a stack is out of sync until the
		// user re-applies the stack or starts a new one from the patch.
		refreshFromPatch: function() {
			var id = getElementId("patch");
			if (id === me.lastPatchId) { return; }
			me.lastPatchId = id;
			var wasKept = liveIsKept;
			liveIsKept = true;
			if (me.current && id === me.livePatchId) {
				me.outOfSync = false;
				return;
			}
			if (me.history[id] !== undefined) {
				restoreState(me.history[id]);
				me.livePatchId = id;
				me.outOfSync = false;
				return;
			}
			var patch = getElement("patch");
			if (followWheel(patch)) {
				// Synplant saves no undo step for the wheel, so undo cannot return to the position before this one.
				if (!wasKept) {
					forgetHistory(me.livePatchId);
				}
				me.livePatchId = id;
				me.outOfSync = false;
				recordHistory(id);
				liveIsKept = false;
				return;
			}
			if (me.current && patch.patchId === me.stackPatchId && !patch.modified) {
				me.current.path = patch.path;
				me.current.name = patch.name;
				me.current.modified = false;
				me.livePatchId = id;
				me.outOfSync = false;
				// Undo returns to the saved patch under this identity.
				recordHistory(id);
				return;
			}
			if (adoptOutsideLevel(patch)) {
				me.livePatchId = id;
				me.outOfSync = false;
				recordHistory(id);
				return;
			}
			// A panel without a stack of its own has nothing to lose, so it follows the patch the user loads.
			if (followsLive() && canBorrowLive()) { borrowLivePatch(); return; }
			if (me.current) { me.outOfSync = true; }
		},

		slotOpen: function(params) {
			var i = +params;
			// A layer with a patch opens the browser in that patch's folder. An empty layer has no folder, and
			// Synplant then starts in the folder a patch was last chosen from.
			var picked = browse("open", "synplant", me.slots[i].dir, null);
			if (picked === null) { return; }
			if (loadIntoSlot(i, picked)) { commit("Patch Stack: load layer"); }
		},
		// An item of a layer's patch menu, checked when it is the patch the layer has.
		slotPick: {
			execute: function(params) {
				var pick = pickOf(params);
				if (loadIntoSlot(pick.index, pick.path)) { commit("Patch Stack: load layer"); }
			},
			checked: function(params) {
				var pick = pickOf(params);
				return me.slots[pick.index].path === pick.path;
			}
		},
		slotStep: function(index, delta) {
			var slot = me.slots[index];
			var list = listPatches(slot.dir);
			if (list.length === 0) { return; }
			var cur = -1;
			for (var k = 0; k < list.length; ++k) {
				if (list[k] === slot.path) { cur = k; break; }
			}
			var next = (cur + delta + list.length) % list.length;
			if (loadIntoSlot(index, list[next])) { commit("Patch Stack: change layer"); }
		},
		// Stepping needs the folder of the layer's patch; clearing needs a patch.
		slotPrev: {
			execute: function(params) { me.slotStep(+params, -1); },
			enabled: function(params) { return !!me.slots[+params].dir; }
		},
		slotNext: {
			execute: function(params) { me.slotStep(+params, +1); },
			enabled: function(params) { return !!me.slots[+params].dir; }
		},
		// Picks from the folder of the layer's patch, or from all factory patches when the layer is empty.
		slotRandom: function(params) {
			var i = +params;
			var list = me.slots[i].dir ? listPatches(me.slots[i].dir) : listFactoryPatches();
			if (list.length === 0) {
				display(translate("Found no patches to pick from. Open a patch with the folder button instead."));
				return;
			}
			if (loadIntoSlot(i, list[random.integer(list.length)])) { commit("Patch Stack: random layer"); }
		},
		slotClear: {
			execute: function(params) {
				if (me.linked) {
					for (var i = 0; i < SLOT_COUNT; ++i) { me.slots[i] = freshSlot(); }
				} else {
					me.slots[+params] = freshSlot();
				}
				// A layer that only showed the loaded patch is emptied without a write: the panel has not changed
				// that patch, and it stays as it is. The empty panel is remembered for it.
				if (me.borrowed && !hasPatches()) {
					releaseEmptyStack();
					recordHistory(me.livePatchId);
					return;
				}
				commit(me.linked ? "Patch Stack: clear layers" : "Patch Stack: clear layer");
			},
			enabled: function(params) { return me.linked ? hasPatches() : !!me.slots[+params].patch; }
		},
		// One switch for the whole stack, shown on every layer. Linking from a layer gives its patch to the other
		// two; from an empty layer the others keep theirs until the next patch is loaded. Unlinking changes no
		// layer.
		slotLink: {
			execute: function(params) {
				if (me.linked) {
					me.linked = false;
					commit("Patch Stack: unlink layers");
				} else {
					me.linked = true;
					if (me.slots[+params].patch) { copySourceToOthers(+params); }
					commit("Patch Stack: link layers");
				}
			},
			checked: function() { return me.linked; }
		},

		// Starts a new stack from the patch that is loaded in Synplant, from the out-of-sync notice in place of
		// Re-apply. It may be a stack of this panel that was changed in Synplant, of which the layer then plays one
		// branch.
		useCurrent: function() {
			takeLivePatch();
			commit("Patch Stack: start from patch");
		},

		// Out-of-sync recovery: rebuild the stack from the current slots and overwrite the live patch,
		// re-taking ownership. writeLive stamps lastPatchId and clears outOfSync, so the overlay drops and
		// editing resumes. With every layer muted the silent stack is written.
		reapply: function() { commit("Patch Stack: re-apply stack"); },

		slotEnable: {
			execute: function(params) { setEnabled(+params, me.slots[+params].enabled ? 0 : 1); },
			checked: function(params) { return me.slots[+params].enabled; },
			enabled: function(params) { return !!me.slots[+params].patch; }
		},
		// Only a live layer can be the main one, and the mark shows the layer the stack is built around.
		slotMain: {
			execute: function(params) { setMainIndex(+params, 1); },
			checked: function(params) { return centerIndexOf(activeIndices()) === +params; },
			enabled: function(params) { return isLive(+params); }
		},

		levels: [ new LevelVar(0), new LevelVar(1), new LevelVar(2) ],
		levelTexts: [ new LevelTextVar(0), new LevelTextVar(1), new LevelTextVar(2) ],
		transposes: [ new TransposeVar(0), new TransposeVar(1), new TransposeVar(2) ],
		transposeTexts: [ new TransposeTextVar(0), new TransposeTextVar(1), new TransposeTextVar(2) ],
		names: [ new NameVar(0), new NameVar(1), new NameVar(2) ],
		nameHints: [ new NameHintVar(0), new NameHintVar(1), new NameHintVar(2) ],
		authors: [ new AuthorVar(0, false), new AuthorVar(1, false), new AuthorVar(2, false) ],
		layeredAuthors: [ new AuthorVar(0, true), new AuthorVar(1, true), new AuthorVar(2, true) ],
		nameMenus: [ new NameMenuVar(0), new NameMenuVar(1), new NameMenuVar(2) ],
		lives: [ new LiveVar(0), new LiveVar(1), new LiveVar(2) ],
		dimmed: [ new DimmedVar(0), new DimmedVar(1), new DimmedVar(2) ],
		anyLive: new AnyLiveVar(),
		linkedVisible: new LinkedVar(),
		positions: [ new PositionVar(0), new PositionVar(1), new PositionVar(2) ],
		spreadKnob: new SpreadVar(),
		detuneKnob: new DetuneVar(),
		spreadText: new SpreadTextVar(),
		detuneText: new DetuneTextVar(),
		bulbDown: new BulbColorVar(CENTER_BRANCH),
		bulbLeft: new BulbColorVar(SIDE_BRANCHES[0]),
		bulbRight: new BulbColorVar(SIDE_BRANCHES[1]),
		bulbDownNum: new BulbNumVar(CENTER_BRANCH),
		bulbLeftNum: new BulbNumVar(SIDE_BRANCHES[0]),
		bulbRightNum: new BulbNumVar(SIDE_BRANCHES[1]),
		outOfSyncVisible: new OutOfSyncVar()
	});
})();
