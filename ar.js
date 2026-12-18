/* ar.js — Trail Marker AR (sensor overlay, no ARKit/ARCore).
 * Camera background + GPS + heading + trig. Tolerates GPS slop: a marker a few
 * meters off still reads correctly. Depends on window.Geo (geo.js).
 *
 * window.openTrailMarkerAR({ latitude, longitude, label, onArrive })
 *
 * TWO THINGS YOU MUST DO (the scaffold can't):
 *  1. Calibrate FOV: open the debug HUD (ⓘ), aim a known-direction landmark to
 *     screen center, nudge FOV +/- until the marker lines up as you pan.
 *  2. Field-test on foot: tune HEADING_ALPHA (lower = calmer) until the marker
 *     feels locked-on while walking.
 */
(function () {
  'use strict';

  var Cap = window.Capacitor;
  var nativeGeo = Cap && Cap.isNativePlatform && Cap.isNativePlatform() &&
    Cap.Plugins && Cap.Plugins.Geolocation;

  // ---- Tunables -------------------------------------------------------------
  var DEFAULT_FOV_DEG = 55;          // GUESS. Calibrate per device/lens/orientation.
  var HEADING_ALPHA = 0.15;          // compass smoothing (new-sample weight); lower = calmer
  var ARRIVE_RADIUS_M = 15;         // proximity radius, including reported GPS accuracy
  var MARKER_VERTICAL = 0.42;        // fixed vertical placement (0=top,1=bottom) for v1
  var FOV_KEY = 'trailapp.ar.fov';

  function getFov() {
    // Reads can throw where writes can (Safari private mode, storage-blocked
    // WebViews) — fall back to the default instead of killing the AR launch.
    try {
      var v = parseFloat(localStorage.getItem(FOV_KEY));
      return (v && v > 20 && v < 120) ? v : DEFAULT_FOV_DEG;
    } catch (e) { return DEFAULT_FOV_DEG; }
  }
  function setFov(v) { try { localStorage.setItem(FOV_KEY, String(v)); } catch (e) {} }

  injectStyles();

  var activeClose = null;
  window.openTrailMarkerAR = function (opts) {
    opts = opts || {};
    function currentOwner() {
      if (!opts.routeLease) return true;
      try { return opts.routeLease.ready() === true; } catch (_) { return false; }
    }
    function pendingOwner() {
      try { return ["checking","unverified"].includes(opts.routeLease?.state?.()); } catch (_) { return false; }
    }
    if (!currentOwner()) return;
    if (activeClose) activeClose();
    var unsubscribeRouteOwner = null;
    var observation = opts.mode === 'observation', autoMapped = false;
    var target = observation ? null : { latitude: opts.latitude, longitude: opts.longitude };
    var invalidTarget = !observation && !validCoordinate(target);
    var label = opts.label || 'Waypoint';
    var onArrive = opts.onArrive;

    var Geo = window.Geo;
    var mathReady = !!Geo && ['smoothHeading', 'norm360'].every(function (name) { return typeof Geo[name] === 'function'; });

    var lines = !observation && !invalidTarget && Geo && Geo.trailLines ? Geo.trailLines(opts.geometry) : [];
    var routeMode = lines.length > 0;
    var closed = false, beta = null, gamma = null, poseAt = 0, positionAt = 0, orientationAt = 0;
    var positionEpoch = null, positionTick = null, orientationTick = null;
    var GPS_MAX_AGE = 15000, HEADING_MAX_AGE = 5000, GPS_CLOCK_SLOP = 1000;
    var motionClock = function () { return window.performance.now(); };
    var compassAccuracy = null, declination = null;
    var NO_DECLINATION = 'Compass correction unavailable. Update the app or use the map.';

    // ---- State --------------------------------------------------------------
    var fovDeg = getFov();
    var pos = null, gpsAcc = null;
    var rawCompass = null, smoothCompass = null;
    var arrived = false, debug = false, raf = 0;
    var stream = null, watchId = null, watchNative = false;
    var cameraError = null, gpsError = null, compassError = null;
    var cameraPending = true, orientationPending = true;
    // origin: the mapped-trail point the route drawing is anchored to, or null.
    var snap = { origin: null, since: 0, fixes: 0, lastAt: 0 };

    // ---- DOM ----------------------------------------------------------------
    var ov = el('div', 'ar-overlay' + (observation ? ' ar-observation' : ''));
    ov.setAttribute('aria-label', observation ? 'AR observation, no destination guidance' : 'AR destination guidance');
    var video = el('video', 'ar-video'); video.setAttribute('playsinline', ''); video.setAttribute('muted', ''); video.muted = true; video.autoplay = true;
    var routeSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    routeSvg.setAttribute('class', 'ar-route'); routeSvg.setAttribute('aria-label', 'Approximate mapped trail');
    var routePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    routeSvg.appendChild(routePath);
    var marker = el('div', 'ar-marker');
    marker.innerHTML = '<div class="ar-pin"><img src="assets/icons/phosphor/map-pin.svg" alt=""></div><div class="ar-card"><div class="ar-label"></div><div class="ar-dist"></div></div>';
    var chevron = el('div', 'ar-chevron'); chevron.innerHTML = '<div class="ar-chev-arrow"></div><div class="ar-chev-text"></div>';
    var hud = el('div', 'ar-hud');
    var banner = el('div', 'ar-banner'); banner.textContent = 'Starting camera…'; banner.setAttribute('role', 'status');
    var confidence = el('div', 'ar-confidence');
    var accuracy = el('div', 'ar-accuracy'); accuracy.textContent = 'GPS accuracy unavailable';
    var proximity = el('div', 'ar-proximity'); proximity.hidden = true;
    proximity.setAttribute('role', 'status');
    var FLAT_QUALIFIER = 'Approximate mapped trail · flat-ground estimate. Follow trail signs and check the map.';
    var TERRAIN_QUALIFIER = 'Approximate mapped trail · terrain-adjusted estimate. Follow trail signs and check the map.';
    var ALIGNED_NOTE = ' Overlay aligned to mapped trail. Your actual position may be beside it.';
    var terrain = routeMode ? (window.TrailTerrain || (window.TrailTerrain = createTerrainLoader())) : null;
    var qualifier = el('div', 'ar-qualifier'); qualifier.textContent = observation ? 'Observation · No destination guidance.' : routeMode ? FLAT_QUALIFIER : 'Direction to a point, not a trail route.';
    confidence.appendChild(proximity);
    confidence.appendChild(accuracy);
    // Always-on proof that step tracking is running, and what it is being used for.
    var walkLine = el('div', 'ar-walk'); walkLine.hidden = true;
    confidence.appendChild(walkLine);
    var discoveryLine = el('div', 'ar-walk ar-discovery'); discoveryLine.hidden = true;
    discoveryLine.setAttribute('role', 'status');
    confidence.appendChild(discoveryLine);
    var choices = el('div', 'ar-map-choices'); choices.hidden = true;
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-label', 'Which mapped trail are you on?');
    confidence.appendChild(choices);
    confidence.appendChild(qualifier);

    var btnClose = el('button', 'ar-btn ar-close'); btnClose.type = 'button'; btnClose.textContent = '✕'; btnClose.title = 'Close AR'; btnClose.setAttribute('aria-label', 'Close AR');
    var btnDebug = el('button', 'ar-btn ar-debug'); btnDebug.type = 'button'; btnDebug.textContent = 'ⓘ'; btnDebug.title = 'Calibrate compass'; btnDebug.setAttribute('aria-label', 'Calibrate compass');
    var btnMap = el('button', 'ar-btn ar-map-fallback'); btnMap.type = 'button'; btnMap.textContent = 'Use map instead'; btnMap.setAttribute('aria-label', 'Close camera and use map instead');

    var compass = el('div', 'ar-compass');
    compass.setAttribute('role', 'img');
    compass.innerHTML = '<div class="ar-compass-dial" aria-hidden="true"><span class="ar-compass-north">N</span><span class="ar-compass-needle">▲</span></div><strong class="ar-compass-reading">—</strong>';
    compass.setAttribute('aria-label', 'Compass unavailable');
    ov.appendChild(compass);
    // Observation has no destination, so it shows where the camera is pointing:
    // compass directions and a horizon line that move with the phone. These need
    // only the compass and tilt sensors, so they work indoors and without GPS.
    var horizon = null, directionLabels = [], orientationNote = null, looseCompass = null, looseAt = 0;
    // The last position ever received. It outlives GPS errors and staleness so the
    // trail line can still be drawn where GPS is lost, such as a slot canyon.
    var lastFix = null;
    // Map identity comes from a fresh location compared to actual nearby map
    // geometries. A visible surface from the separate camera detector is not
    // evidence for the map identity and never changes this decision.
    var discover = observation && typeof opts.discover === 'function' ? opts.discover : null;
    var seeking = false, soughtAt = 0, soughtFrom = null, mapCandidates = null;
    var mapSelection = null, mapFailed = false, choicesKey = '', dismissedKey = '', pendingMapMatch = null;
    var mapCourseFixes = [], mapFixHasAcquisitionTime = false, newestMapAcquisition = null;
    // Camera heading is a viewing direction, not a travel direction. Only
    // three distinctly timed, precise GPS fixes can supply course evidence.
    function rememberMapCourse(timestamp) {
      if (!discover) return;
      if (!Number.isFinite(timestamp) || !goodFix() || gpsAcc > 6) { mapCourseFixes = []; return; }
      var previous = mapCourseFixes[mapCourseFixes.length - 1];
      if (previous && positionAt <= previous.at) { mapCourseFixes = []; return; }
      if (previous && positionAt - previous.at > 15000) mapCourseFixes = [];
      mapCourseFixes.push({ position: pos, accuracy: gpsAcc, at: positionAt });
      mapCourseFixes = mapCourseFixes.filter(function (fix) { return positionAt - fix.at <= 15000; }).slice(-48);
    }

    function getMapCourse() {
      var last = mapCourseFixes[mapCourseFixes.length - 1];
      if (mapCourseFixes.length < 3 || last.at !== positionAt ||
          !['bearing', 'angularDelta'].every(function (name) { return typeof Geo[name] === 'function'; }))
        return null;
      function courseLeg(from, to) {
        var elapsed = (to.at - from.at) / 1000;
        var distance = Geo.distance(from.position, to.position);
        if (elapsed < 1 || distance < Math.max(5, 0.8 * (from.accuracy + to.accuracy)) ||
            distance / elapsed < 0.6 || distance / elapsed > 4.5) return null;
        return { distance: distance, heading: Geo.bearing(from.position, to.position) };
      }
      // A high callback rate does not mean the last three callbacks supply
      // enough displacement. Use a midpoint in the same bounded fresh window.
      for (var i = 0; i < mapCourseFixes.length - 2; i++) {
        var first = mapCourseFixes[i], span = Geo.distance(first.position, last.position);
        if (span < Math.max(14, first.accuracy + last.accuracy + 2)) continue;
        var maxProgress = 0;
        var coherent = mapCourseFixes.slice(i + 1, -1).every(function (fix) {
          var fromStart = Geo.distance(first.position, fix.position);
          var toEnd = Geo.distance(fix.position, last.position);
          var progress = (span * span + fromStart * fromStart - toEnd * toEnd) / (2 * span);
          var crossTrack = Math.sqrt(Math.max(0, fromStart * fromStart - progress * progress));
          var slack = Math.max(3, fix.accuracy);
          if (crossTrack > slack || progress < maxProgress - slack || progress > span + slack) return false;
          maxProgress = Math.max(maxProgress, progress);
          return true;
        });
        // Do not mine a shorter subset out of a visibly incoherent walk.
        if (!coherent) return null;
        var middles = mapCourseFixes.slice(i + 1, -1).sort(function (a, b) {
          return Math.abs(2 * a.at - first.at - last.at) - Math.abs(2 * b.at - first.at - last.at);
        });
        for (var j = 0; j < middles.length; j++) {
          var middle = middles[j], forward = courseLeg(first, middle), onward = courseLeg(middle, last);
          if (forward && onward && Math.abs(Geo.angularDelta(forward.heading, onward.heading)) <= 28)
            return { fixes: [first, middle, last], legs: [forward, onward] };
        }
      }
      return null;
    }

    function rankByMapCourse(close, course) {
      if (!course) return { supported: null, rejected: [] };
      var fixes = course.fixes, legs = course.legs;
      var supported = null, rejected = [];
      close.forEach(function (entry) {
        var matches = fixes.map(function (fix) {
          return Geo.nearestOnLines(entry.candidate.lines, fix.position, true);
        });
        // Missing or internally ambiguous geometry cannot rule out a rival.
        if (matches.some(function (match) { return !match || match.ambiguous; })) return;
        var allClose = matches.every(function (match, i) {
          return match.distance <= Math.max(3, fixes[i].accuracy);
        });
        var clearlyAway = matches.some(function (match, i) {
          return match.distance > Math.max(10, 2 * fixes[i].accuracy);
        });
        var agreement = matches.slice(1).map(function (to, i) {
          var from = matches[i], length = Geo.distance(from, to), leg = legs[i];
          if (length < 0.4 * leg.distance) return 0;
          var delta = Math.abs(Geo.angularDelta(leg.heading, Geo.bearing(from, to)));
          if (delta >= 60) return 0;
          return delta <= 30 && length >= 0.6 * leg.distance && length <= 1.5 * leg.distance ? 1 : null;
        });
        if (allClose && agreement.every(function (value) { return value === 1; })) {
          // A route must connect the snaps in walked order and at plausible
          // distance along its geometry, not just straight-line proximity.
          var alongA = matches[1].along - matches[0].along;
          var alongB = matches[2].along - matches[1].along;
          if (matches.every(function (match) { return match.part === matches[0].part; }) &&
              alongA * alongB > 0 &&
              [alongA, alongB].every(function (along, i) {
                return Math.abs(along) <= Math.max(legs[i].distance + 3, 1.5 * legs[i].distance);
              })) supported = entry;
        } else if (clearlyAway || agreement.every(function (value) { return value === 0; })) rejected.push(entry);
      });
      return { supported: supported && rejected.length === close.length - 1 ? supported : null, rejected: rejected };
    }
    var discoveryNote = discover ? 'Looking for a mapped trail near you…' : '';
    function seekTrail() {
      if (!discover || seeking || closed || !pos || !mathReady) return;
      if (soughtFrom && Date.now() - soughtAt < 60000 && Geo.distance(soughtFrom, pos) < 100) return;
      if (soughtFrom && Geo.distance(soughtFrom, pos) >= 100) {
        mapCandidates = null; mapFailed = false; pendingMapMatch = null; dismissedKey = ''; if (autoMapped) clearMapMatch();
      }
      seeking = true; soughtAt = Date.now();
      var query = soughtFrom = { latitude: pos.latitude, longitude: pos.longitude };
      Promise.resolve().then(function () { return discover(query); }).then(function (found) {
        seeking = false;
        if (closed) return;
        if (!pos || Geo.distance(query, pos) >= 100) { soughtFrom = null; seekTrail(); return; }
        mapFailed = !!(found && !Array.isArray(found) && found.available === false);
        var payload = found && Array.isArray(found.candidates) ? found.candidates : Array.isArray(found) ? found : found && found.geometry ? [found] : [];
        mapCandidates = payload.map(function (item, i) {
          var geometry = item && Geo.trailLines ? Geo.trailLines(item.geometry) : [];
          return geometry.length ? { id: String(item.id == null ? i : item.id), name: String(item.name || 'Unnamed mapped path'), lines: geometry } : null;
        }).filter(Boolean);
        updateMapMatch(); schedule();
      }, function () {
        seeking = false;
        if (closed) return;
        if (!pos || Geo.distance(query, pos) >= 100) { soughtFrom = null; seekTrail(); return; }
        mapFailed = true; updateMapMatch(); schedule();
      });
    }

    function updateMapMatch() {
      if (!discover) return;
      var note = '', options = [];
      // Callback arrival may support displaying approximate location, but does
      // not establish when a GPS fix used for trail identity was acquired.
      if (!mapFixHasAcquisitionTime || !goodFix()) note = 'GPS is too uncertain to identify a mapped trail.';
      else if (mapFailed && (!mapCandidates || !mapCandidates.length)) note = 'Mapped-trail data is unavailable here.';
      else if (mapCandidates == null) note = 'Looking for a mapped trail near you…';
      else {
        var accuracy = Math.max(3, gpsAcc);
        var ranked = mapCandidates.map(function (candidate) {
          var nearest = Geo.nearestOnLines(candidate.lines, pos);
          return nearest && nearest.distance <= 150 ? { candidate: candidate, distance: nearest.distance } : null;
        }).filter(Boolean).sort(function (a, b) { return a.distance - b.distance || a.candidate.id.localeCompare(b.candidate.id); });
        var best = ranked[0];
        var close = ranked.filter(function (entry) {
          return entry.distance <= Math.max(12, accuracy * 2) && entry.distance <= best.distance + Math.max(5, accuracy * 2);
        });
        var selected = mapSelection && mapSelection.manual ? close.find(function (entry) { return entry.candidate.id === mapSelection.id; }) : null;
        if (selected) { adoptTrail(selected.candidate, true); return; }
        var course = !mapFailed && close.length ? getMapCourse() : null;
        var courseRank = course ? rankByMapCourse(close, course) : null;
        if (!best) note = 'No mapped trail found within 150 m of you.';
        else if (close.length > 1) {
          var byCourse = courseRank && courseRank.supported;
          if (byCourse) { pendingMapMatch = null; adoptTrail(byCourse.candidate, false); return; }
          note = 'More than one mapped trail fits your location. Which trail are you on?'; options = close.slice(0, 4);
        }
        else if (mapFailed) note = 'Incomplete map data cannot confirm a mapped trail here.';
        else if (courseRank && courseRank.supported !== best)
          note = 'Your direction of travel does not confirm this mapped trail.';
        else if (best.distance <= Math.max(6, accuracy * 1.25)) {
          // Promise completion or duplicate timestamps must not manufacture a
          // second fix. Require the same unique best fit in two fresh samples.
          if (mapSelection && !mapSelection.manual && mapSelection.id === best.candidate.id) {
            adoptTrail(best.candidate, false); return;
          }
          if (!pendingMapMatch || pendingMapMatch.id !== best.candidate.id ||
              positionAt < pendingMapMatch.at || positionAt - pendingMapMatch.at > 15000)
            pendingMapMatch = { id: best.candidate.id, at: positionAt };
          if (positionAt - pendingMapMatch.at >= 700) {
            pendingMapMatch = null; adoptTrail(best.candidate, false); return;
          }
          if (autoMapped) clearMapMatch();
          discoveryNote = 'Waiting for another GPS fix to confirm the mapped trail.';
          showMapChoices([]);
          return;
        } else note = 'No confident mapped match at your location.';
      }
      pendingMapMatch = null;
      if (autoMapped) clearMapMatch();
      discoveryNote = note;
      showMapChoices(options);
    }

    function showMapChoices(options) {
      var key = options.map(function (entry) { return entry.candidate.id; }).sort().join('|');
      if (!options.length) dismissedKey = '';
      if (!key || key === dismissedKey) {
        choices.hidden = true;
        if (key && key === dismissedKey) discoveryNote = 'Mapped trail uncertain. Still looking for a clear match.';
        return;
      }
      choices.hidden = false;
      if (choicesKey === key) return;
      choicesKey = key;
      choices.replaceChildren();
      options.forEach(function (entry) {
        var btn = el('button'); btn.type = 'button'; btn.textContent = entry.candidate.name;
        if (options.some(function (other) { return other !== entry && other.candidate.name === entry.candidate.name; }))
          btn.textContent += ' (' + Math.round(entry.distance) + ' m away)';
        btn.addEventListener('click', function () {
          if (closed || choices.hidden || !goodFix()) return;
          adoptTrail(entry.candidate, true); schedule();
        });
        choices.appendChild(btn);
      });
      var skip = el('button'); skip.type = 'button'; skip.textContent = 'Keep looking';
      skip.addEventListener('click', function () { dismissedKey = key; showMapChoices(options); schedule(); });
      choices.appendChild(skip);
    }

    function adoptTrail(found, manual) {
      var initial = !autoMapped || !mapSelection || mapSelection.id !== found.id;
      autoMapped = true; observation = false; routeMode = true; lines = found.lines;
      mapSelection = { id: found.id, manual: manual };
      discoveryNote = found.name + (manual ? ' · mapped trail you chose.' : ' · matched using map and GPS.');
      showMapChoices([]);
      label = found.name;
      if (!initial) return;
      snap = { origin: null, since: 0, fixes: 0, lastAt: 0 };
      terrain = window.TrailTerrain || (window.TrailTerrain = createTerrainLoader());
      ov.classList.remove('ar-observation');
      ov.setAttribute('aria-label', 'AR camera with mapped trail overlay, no destination guidance');
      ov.insertBefore(banner, hud);
      if (orientationNote) orientationNote.style.display = 'none';
      directionLabels.forEach(function (item) { item.el.style.display = 'none'; });
      if (pos && terrain) terrain.ensure(pos.latitude, pos.longitude).then(schedule, schedule);
    }

    function clearMapMatch() {
      autoMapped = false; observation = true; routeMode = false;
      mapSelection = null; lines = []; terrain = null;
      ov.classList.add('ar-observation');
      ov.setAttribute('aria-label', 'AR observation, no destination guidance');
      confidence.insertBefore(banner, accuracy);
      qualifier.textContent = 'Observation · No destination guidance.';
    }
    // Where GPS was last good, and how far the hiker has walked from it since,
    // from the step counter and the compass. This keeps the estimated position
    // moving when GPS is lost. Each step adds doubt, so the band widens with it.
    var anchor = null, reckon = { east: 0, north: 0, walked: 0, lastDistance: 0 };
    var STEP_METERS = 0.7, RECKON_DOUBT = 0.3, stepSource = null, stepHandle = null, turnHandle = null, stepTimer = null, stepState = 'off';
    // A switch in the ⓘ panel that ignores GPS in this camera view, so step tracking
    // can be checked where GPS is good. It changes nothing outside this view.
    var gpsMuted = false;
    function goodFix() { return !gpsMuted && gpsFresh() && Number.isFinite(gpsAcc) && gpsAcc > 0 && gpsAcc <= 25; }
    // iOS reports steps in batches a few seconds apart. Each batch moves the
    // estimate along the average direction the camera faced while those steps were
    // taken. Only the displayed total runs ahead between batches; the position
    // never moves on distance the step counter has not confirmed.
    var stepCount = 0, pace = 0, sampleAt = 0;
    // Direction comes from the gyroscope, which holds steady indoors and beside
    // steel or rock where the compass swings. The compass only sets which way is
    // north for it, and only while GPS is good; after that the gyroscope carries it.
    var turn = { relative: null, at: 0, north: null, sumSin: 0, sumCos: 0, count: 0 };
    function compassNow() {
      return compassReliable() ? smoothCompass : Number.isFinite(looseCompass) && Date.now() - looseAt <= 5000 ? looseCompass : null;
    }
    function onTurn(sample) {
      if (closed || !sample || !Number.isFinite(sample.relativeDegrees)) return;
      turn.relative = sample.relativeDegrees; turn.at = Date.now();
      var compass = compassNow();
      if (compass != null && (turn.north == null || goodFix())) {
        var north = Geo.norm360(compass - turn.relative);
        turn.north = turn.north == null ? north : Geo.smoothHeading(turn.north, north, 0.05);
      }
      if (turn.north == null) return;
      var facing = Geo.toRad(Geo.norm360(turn.relative + turn.north));
      turn.sumSin += Math.sin(facing); turn.sumCos += Math.cos(facing); turn.count++;
    }
    // Magnetic direction walked during the last batch, or null when unknown.
    function batchDirection() {
      var mean = turn.count && Math.hypot(turn.sumSin, turn.sumCos) > 1e-6
        ? Geo.norm360(Geo.toDeg(Math.atan2(turn.sumSin, turn.sumCos))) : null;
      turn.sumSin = 0; turn.sumCos = 0; turn.count = 0;
      return mean != null ? mean : compassNow();
    }
    function advance(meters, facing) {
      if (!(meters > 0) || goodFix() || !anchor || anchor.declination == null || facing == null) return;
      var course = Geo.toRad(Geo.norm360(facing + anchor.declination));
      reckon.east += meters * Math.sin(course); reckon.north += meters * Math.cos(course); reckon.walked += meters;
    }
    function onSteps(sample) {
      if (closed || !sample) return;
      var total = Number.isFinite(sample.distanceMeters) ? sample.distanceMeters
        : Number.isFinite(sample.steps) ? sample.steps * STEP_METERS : null;
      if (total == null) return;
      if (Number.isFinite(sample.steps)) stepCount = sample.steps;
      var walked = total - reckon.lastDistance, now = Date.now(), seconds = (now - sampleAt) / 1000;
      reckon.lastDistance = total;
      pace = walked > 0 && sampleAt && seconds >= 1 && seconds <= 15 ? walked / seconds : 0;
      sampleAt = now;
      var facing = batchDirection();
      schedule();
      if (walked > 0 && walked <= 50) advance(walked, facing);
    }
    function shownDistance() {
      var ahead = pace > 0 ? pace * Math.min(5, Math.max(0, (Date.now() - sampleAt) / 1000)) : 0;
      return reckon.lastDistance + ahead;
    }
    function startSteps() {
      var native = window.Capacitor && (!window.Capacitor.isNativePlatform || window.Capacitor.isNativePlatform());
      var plugins = native && window.Capacitor.Plugins;
      stepSource = plugins && plugins.StepDistance && plugins.StepDistance.start ? plugins.StepDistance : null;
      if (!mathReady) stepSource = null;
      if (!stepSource) return;
      stepTimer = setInterval(schedule, 500);
      Promise.resolve().then(function () { return stepSource.addListener('headingChange', onTurn); }).then(function (handle) {
        turnHandle = handle;
        if (closed && handle && handle.remove) handle.remove();
      }).catch(function () {});
      Promise.resolve().then(function () { return stepSource.addListener('stepChange', onSteps); }).then(function (handle) {
        stepHandle = handle;
        if (closed && handle && handle.remove) handle.remove();
      }).catch(function () {});
      Promise.resolve().then(function () { return stepSource.start(); }).then(function (result) {
        stepState = result && result.supported === false ? 'unsupported' : 'running'; schedule();
      }).catch(function () { stepState = 'unsupported'; schedule(); });
    }
    // The line of text about steps, and in observation an arrow back to where GPS
    // was last good. The arrow only ever points back along the hiker's own path.
    function renderWalk() {
      walkLine.hidden = stepState === 'off' || !mathReady;
      if (!mathReady) return;
      var away = Math.hypot(reckon.east, reckon.north);
      var tracking = anchor && reckon.walked > 0 && !goodFix();
      walkLine.textContent = stepState === 'unsupported' ? 'Step counter unavailable on this device.'
        : tracking ? (gpsMuted ? 'GPS ignored for testing. ' : 'No good GPS. ') + Geo.formatDistance(reckon.walked) + ' walked since your last good fix; it is about ' +
            Geo.formatDistance(away) + ' behind you (±' + Math.ceil(anchor.accuracy + RECKON_DOUBT * reckon.walked) + ' m).'
        : 'Step counter running: ' + Math.round(stepCount) + (Math.round(stepCount) === 1 ? ' step, ' : ' steps, ') +
            Geo.formatDistance(shownDistance()) + ' walked since the camera opened.';
      if (!observation) return;
      var facing = turn.north != null && Date.now() - turn.at <= 2000 ? Geo.norm360(turn.relative + turn.north) : compassNow();
      if (!tracking || away < 3 || facing == null || anchor.declination == null) { chevron.style.display = 'none'; marker.style.display = 'none'; return; }
      var back = Geo.norm360(Geo.toDeg(Math.atan2(-reckon.east, -reckon.north)));
      var proj = Geo.projectToScreen({ bearingToTarget: back, heading: Geo.norm360(facing + anchor.declination), fovDeg: fovDeg, width: ov.clientWidth || window.innerWidth });
      var text = 'Last good GPS · ' + Geo.formatDistance(away);
      if (proj.onScreen && Number.isFinite(proj.x)) {
        chevron.style.display = 'none';
        marker.style.display = 'block'; marker.style.left = proj.x + 'px';
        marker.style.top = ((ov.clientHeight || window.innerHeight) * MARKER_VERTICAL) + 'px';
        marker.querySelector('.ar-label').textContent = 'Last good GPS';
        marker.querySelector('.ar-dist').textContent = Geo.formatDistance(away);
      } else {
        marker.style.display = 'none';
        chevron.style.display = 'flex'; chevron.className = 'ar-chevron ' + proj.side;
        chevron.querySelector('.ar-chev-arrow').textContent = proj.side === 'right' ? '▶' : '◀';
        chevron.querySelector('.ar-chev-text').textContent = 'Turn ' + proj.side + ' · ' + text;
      }
    }
    function stopSteps() {
      clearInterval(stepTimer); stepTimer = null;
      if (!stepSource) return;
      try { if (stepHandle && stepHandle.remove) stepHandle.remove(); } catch (e) {}
      try { if (turnHandle && turnHandle.remove) turnHandle.remove(); } catch (e) {}
      var source = stepSource;
      Promise.resolve().then(function () { return source.stop(); }).catch(function () {});
      stepSource = null; stepHandle = null; turnHandle = null;
    }
    if (observation || routeMode) {
      horizon = el('div', 'ar-horizon'); horizon.style.display = 'none';
      horizon.setAttribute('aria-hidden', 'true');
      ov.appendChild(horizon);
    }
    if (observation) {
      orientationNote = el('div', 'ar-orientation-note'); orientationNote.style.display = 'none';
      orientationNote.textContent = 'Compass accuracy is low here. Directions are approximate.';
      ov.appendChild(orientationNote);
      ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].forEach(function (name, index) {
        var label = el('div', 'ar-direction' + (name === 'N' ? ' ar-direction-north' : ''));
        label.textContent = name; label.style.display = 'none';
        ov.appendChild(label);
        directionLabels.push({ el: label, bearing: index * 45 });
      });
    }
    ov.appendChild(video);
    ov.appendChild(routeSvg);
    ov.appendChild(chevron);
    ov.appendChild(marker);
    if (observation) confidence.insertBefore(banner, accuracy);
    else ov.appendChild(banner);
    ov.appendChild(hud);
    ov.appendChild(confidence);
    ov.appendChild(btnClose);
    ov.appendChild(btnDebug);
    ov.appendChild(btnMap);
    document.body.appendChild(ov);

    marker.querySelector('.ar-label').textContent = label;

    btnDebug.setAttribute('aria-expanded', 'false');
    btnClose.addEventListener('click', function () { close(); });
    btnMap.addEventListener('click', function () { close(); });
    btnDebug.addEventListener('click', function () { debug = !debug; hud.style.display = debug ? 'block' : 'none'; confidence.hidden = debug && !observation; btnDebug.setAttribute('aria-expanded', String(debug)); schedule(); });

    // ---- Sensors ------------------------------------------------------------
    activeClose = close;
    if (opts.routeLease && typeof opts.routeLease.subscribe === "function") {
      unsubscribeRouteOwner = opts.routeLease.subscribe(function () { if (!currentOwner() && !pendingOwner()) close(); else schedule(); });
    }
    var freshnessTimer = setInterval(schedule, 1000);
    var liveSignReader = null;
    if (observation && window.BlackrowLiveSignText) {
      try {
        liveSignReader = window.BlackrowLiveSignText.attach({
          video: video, panel: confidence,
          isCameraUsable: function () { return !!stream && !closed && !cameraPending && !cameraError; }
        });
      } catch (_) { /* Optional native capability must never stop camera AR. */ }
    }
    window.addEventListener('resize', onResize);
    // Screen rotation can arrive without either a resize or a new device pose.
    // Reproject the existing live overlay on the next frame in either API mode.
    var screenRotation = screen.orientation && typeof screen.orientation.addEventListener === 'function'
      ? screen.orientation : null;
    if (screenRotation) screenRotation.addEventListener('change', onResize);
    else window.addEventListener('orientationchange', onResize);
    function onResize() { if (liveSignReader) liveSignReader.invalidate(); schedule(); }
    document.addEventListener('visibilitychange', onVisibility);
    function onVisibility() { if (document.hidden) close(); }
    window.addEventListener('pagehide', onPagehide);
    function onPagehide() { close(); }
    start();
    startSteps();


    function start() {
      // All three sensors start independently during this gesture. Pending system
      // prompts must never block another sensor or the overlay's Close control.
      var orientationPermission;
      try {
        orientationPermission = typeof DeviceOrientationEvent !== 'undefined' &&
          typeof DeviceOrientationEvent.requestPermission === 'function'
          ? DeviceOrientationEvent.requestPermission() : 'granted';
      } catch (e) { orientationPermission = 'denied'; }
      Promise.resolve(orientationPermission).then(function (permission) {
        if (closed) return;
        orientationPending = false;
        if (permission !== 'granted') compassError = 'Compass permission denied. Close and reopen camera to retry.';
        else {
          window.addEventListener('deviceorientationabsolute', onOrient, true);
          window.addEventListener('deviceorientation', onOrient, true);
        }
        schedule();
      }, function () {
        if (closed) return;
        orientationPending = false;
        compassError = 'Compass permission denied. Close and reopen camera to retry.';
        schedule();
      });
      void startCamera();
      void startLocation();
      schedule();
    }

    async function startCamera() {
      try {
        var acquired = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } }, audio: false
        });
        if (closed) { acquired.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = acquired;
        video.srcObject = stream;
        stream.getTracks().forEach(function (track) {
          track.addEventListener && track.addEventListener('ended', cameraEnded);
          track.addEventListener && track.addEventListener('mute', cameraMuted);
          track.addEventListener && track.addEventListener('unmute', cameraRecovered);
        });
      } catch (e) {
        if (closed) return;
        cameraError = 'Camera unavailable — ' + (e && e.message ? e.message : 'permission denied');
      }
      if (closed) return;
      cameraPending = false;
      schedule();
    }
    function cameraEnded() { if (!closed) { cameraError = 'Camera stopped. Close and reopen AR to retry.'; if (liveSignReader) liveSignReader.invalidate(); schedule(); } }
    function cameraMuted() { if (!closed) { cameraError = 'Camera interrupted. Waiting for camera recovery.'; if (liveSignReader) liveSignReader.invalidate(); schedule(); } }
    function cameraRecovered() { if (!closed) { cameraError = null; schedule(); } }

    async function startLocation() {
      var geoOptions = { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 };
      try {
        if (nativeGeo && typeof nativeGeo.watchPosition === 'function') {
          watchNative = true;
          var acquiredId = await nativeGeo.watchPosition(geoOptions, function (position, error) {
            if (error || !position) { onGpsError(error); return; }
            onPos(position);
          });
          if (closed) { clearOwnedWatch(acquiredId); return; }
          watchId = acquiredId;
        } else if (navigator.geolocation && typeof navigator.geolocation.watchPosition === 'function') {
          watchId = navigator.geolocation.watchPosition(onPos, onGpsError, geoOptions);
        } else onGpsError({ message: 'Geolocation not available on this device.' });
      } catch (e) { onGpsError(e); }
      schedule();
    }
    function clearOwnedWatch(id) {
      if (id == null) return;
      if (watchNative && nativeGeo && typeof nativeGeo.clearWatch === 'function') {
        Promise.resolve(nativeGeo.clearWatch({ id: id })).catch(function () {});
      } else if (navigator.geolocation) navigator.geolocation.clearWatch(id);
    }

    function onGpsError(e) {
      if (closed) return;
      gpsError = 'GPS error: ' + (e && e.message ? e.message : 'denied');
      clearSnap();
      mapCourseFixes = []; pendingMapMatch = null;
      pos = null; gpsAcc = null; declination = null;
      marker.style.display = 'none'; chevron.style.display = 'none';
      schedule();
    }

    // Route drawing may anchor to the mapped trail when the fix sits just beside it,
    // so GPS wander does not swim the line sideways. Only the projection origin moves;
    // proximity, freshness and every other decision keep the raw fix.
    function clearSnap() { snap.origin = null; snap.since = 0; snap.fixes = 0; snap.lastAt = 0; }
    function updateSnap(previousAt) {
      if (previousAt && positionAt - previousAt > 15000) clearSnap();
      var match = Geo.nearestOnLines(lines, pos);
      var usable = !!match && !match.ambiguous && Number.isFinite(gpsAcc) && gpsAcc > 0;
      if (snap.origin) {
        if (usable && match.distance <= Math.min(1.5 * gpsAcc, 15)) snap.origin = match; else clearSnap();
        return;
      }
      if (!usable || match.distance > Math.min(gpsAcc, 10)) { clearSnap(); return; }
      if (!snap.fixes) { snap.since = positionAt; snap.fixes = 1; }
      else if (positionAt !== snap.lastAt) snap.fixes++;
      snap.lastAt = positionAt;
      if (snap.fixes >= 2 && positionAt - snap.since >= 2000) snap.origin = match;
    }

    function onPos(p) {
      if (closed) return;
      var coords = p && p.coords, observed = p && p.timestamp;
      if (!coords || ![coords.latitude, coords.longitude, observed].every(Number.isFinite) ||
          Math.abs(coords.latitude) > 90 || Math.abs(coords.longitude) > 180 || observed <= 0) return;
      var age = Date.now() - observed;
      // Missing, stale, future or regressive observations cannot replace a good
      // fix. Permit slight forward clock skew without extending the lifetime.
      if (age < -GPS_CLOCK_SLOP || age > GPS_MAX_AGE ||
          (positionEpoch != null && observed <= positionEpoch)) return;
      var received = motionClock(), previousAt = positionAt, previousTick = positionTick;
      var captured = received - Math.max(0, age);
      if (previousTick != null && captured <= previousTick) return;
      positionEpoch = observed;
      positionTick = captured;
      positionAt = observed;
      mapFixHasAcquisitionTime = true;
      if (discover) newestMapAcquisition = observed;
      gpsError = null;
      pos = { latitude: p.coords.latitude, longitude: p.coords.longitude };
      declination = Geo && typeof Geo.declination === 'function' ? Geo.declination(pos.latitude, pos.longitude, new Date(positionAt)) : null;
      if (!Number.isFinite(declination)) declination = null;
      gpsAcc = p.coords.accuracy;
      lastFix = { latitude: pos.latitude, longitude: pos.longitude, accuracy: gpsAcc, at: Math.min(positionAt, Date.now()), declination: declination };
      if (goodFix()) { anchor = lastFix; reckon.east = 0; reckon.north = 0; reckon.walked = 0; }
      rememberMapCourse(p.timestamp);
      seekTrail();
      if (discover) updateMapMatch();
      if (routeMode) updateSnap(previousAt);
      // Route heights come from terrain tiles around the fix. Loading stays out of
      // rendering; a finished load just triggers another render.
      if (terrain) terrain.ensure(pos.latitude, pos.longitude).then(schedule, schedule);
      schedule();
    }

    function onOrient(e) {
      if (liveSignReader) liveSignReader.pose(e);
      if (closed || !mathReady || orientationPending || compassError) return;
      beta = Number.isFinite(e.beta) ? e.beta : null;
      gamma = Number.isFinite(e.gamma) ? e.gamma : null;
      poseAt = Date.now();
      compassAccuracy = Number.isFinite(e.webkitCompassAccuracy) ? e.webkitCompassAccuracy : null;
      schedule();
      // Relative orientation supplies tilt, not a replacement compass reading.
      if (e.webkitCompassHeading == null && !e.absolute) return;
      var h = headingFromEvent(e);
      if (!Number.isFinite(h)) { rawCompass = null; smoothCompass = null; looseCompass = null; return; }
      rawCompass = h;
      // Kept even when accuracy is poor, as it is indoors: observation shows an
      // approximate direction and says so, while guidance still requires accuracy.
      looseCompass = Geo.smoothHeading(looseCompass, h, HEADING_ALPHA); looseAt = Date.now();
      // An inaccurate reading must not enter the smoother, or the next accurate one
      // would unlock a heading still dragged off by it. Restart from that reading.
      if (compassAccuracy != null && (compassAccuracy < 0 || compassAccuracy > 25)) {
        smoothCompass = null;
        schedule();
        return;
      }
      orientationAt = Date.now();
      orientationTick = motionClock();
      smoothCompass = Geo.smoothHeading(smoothCompass, h, HEADING_ALPHA);
      schedule();
    }

    // Magnetic heading of the camera. Both platforms are magnetic: WebKit forwards
    // CLHeading.magneticHeading, and Android's absolute frame is magnetic north.
    function headingFromEvent(e) {
      if (Number.isFinite(e.webkitCompassHeading)) {
        // WebKit uses a negative heading for an invalid compass direction.
        return e.webkitCompassHeading >= 0 ? e.webkitCompassHeading : null;
      }
      return e.absolute && typeof Geo.backCameraHeading === 'function' ? Geo.backCameraHeading(e.alpha, e.beta, e.gamma) : null;
    }

    // Trail and target bearings are true north, so the compass needs declination,
    // which needs a position. Until then there is no camera heading to project with.
    function trueCompass() {
      return !mathReady || !gpsFresh() || smoothCompass == null || declination == null ? null : Geo.norm360(smoothCompass + declination);
    }

    function freshLocal(t, limit) { var age = motionClock() - t; return t != null && age >= 0 && age <= limit; }
    function gpsFresh() { return !!pos && freshLocal(positionTick, GPS_MAX_AGE); }
    function compassReliable() {
      return !orientationPending && !compassError && Number.isFinite(smoothCompass) && freshLocal(orientationTick, HEADING_MAX_AGE) &&
        (compassAccuracy == null || (compassAccuracy >= 0 && compassAccuracy <= 25));
    }
    function sensorStatus() {
      var issues = [];
      if (invalidTarget) issues.push('Invalid destination. Close AR and select a valid point.');
      if (!mathReady) issues.push('Compass math module unavailable. Use the map or reopen the app.');
      if (cameraError) issues.push(cameraError);
      else if (cameraPending) issues.push('Camera request pending…');
      if (gpsError) issues.push(gpsError);
      else if (!gpsFresh()) issues.push(positionEpoch != null && Date.now() + GPS_CLOCK_SLOP < positionEpoch ? 'Device time changed. Close and reopen the camera, or use the map.' : 'Waiting for a fresh GPS fix…');
      if (compassError) issues.push(compassError);
      else if (orientationPending) issues.push('Compass permission pending…');
      else if (!compassReliable()) issues.push('Waiting for a reliable compass. Move phone in a figure eight.');
      if (!observation && gpsFresh() && declination == null) issues.push(NO_DECLINATION);
      return issues.join(' ');
    }

    // ---- Render -------------------------------------------------------------
    function schedule() { if (!closed && !raf) raf = requestAnimationFrame(render); }

    function render() {
      raf = 0;
      if (closed) return;
      if (!currentOwner()) {
        if (!pendingOwner()) { close(); return; }
        routePath.setAttribute("d", "");
        marker.style.display = "none"; chevron.style.display = "none";
        proximity.hidden = true;
        banner.textContent = "Checking the saved route. Use the map until it is confirmed.";
        return;
      }
      if (discover && !goodFix() && (autoMapped || pendingMapMatch || !choices.hidden)) updateMapMatch();
      renderCompass();
      renderWalk();
      discoveryLine.hidden = !discoveryNote;
      discoveryLine.textContent = discoveryNote;
      var status = sensorStatus();
      banner.textContent = status;
      banner.style.display = status ? 'block' : 'none';
      if (routeMode) { renderRoute(); return; }
      accuracy.textContent = Number.isFinite(gpsAcc) && gpsAcc > 0
        ? 'GPS accuracy ±' + Math.ceil(gpsAcc) + ' m'
        : 'GPS accuracy unavailable';
      if (observation) renderOrientation();
      if (observation || invalidTarget || !mathReady || !pos) {
        marker.style.display = 'none'; chevron.style.display = 'none';
        routePath.setAttribute('d', '');
        proximity.hidden = true; proximity.textContent = '';
        if (observation) renderWalk();
        setHud(null, null, trueCompass()); return;
      }

      var bearingToTarget = Geo.bearing(pos, target);
      var dist = Geo.distance(pos, target);
      // The marker shows where the camera points, so it uses the compass and never
      // walking course: hikers look sideways while moving.
      // Like the route, no camera means no AR marker and no activation report.
      var problem = sensorStatus();
      banner.style.display = problem ? 'block' : 'none';
      if (problem) banner.textContent = problem;

      var camera = problem || !validProjectionPose(cameraPose()) ? null : trueCompass();
      var proj = camera == null ? null : Geo.projectToScreen({
        bearingToTarget: bearingToTarget, heading: camera,
        fovDeg: fovDeg, width: ov.clientWidth
      });

      var distStr = Geo.formatDistance(dist);
      if (proj && proj.onScreen && Number.isFinite(proj.x) && Number.isFinite(dist)) {
        marker.style.display = 'block';
        marker.style.left = proj.x + 'px';
        marker.style.top = (ov.clientHeight * MARKER_VERTICAL) + 'px';
        marker.querySelector('.ar-dist').textContent = distStr;
        chevron.style.display = 'none';
        // The bridge enforces once per app session and a zero-property payload.
        // Repeated animation frames therefore cannot inflate activation.
        reportSuccess();
      } else {
        marker.style.display = 'none';
        if (proj) {
          chevron.style.display = 'flex';
          chevron.className = 'ar-chevron ' + proj.side;
          chevron.querySelector('.ar-chev-arrow').textContent = proj.side === 'right' ? '▶' : '◀';
          chevron.querySelector('.ar-chev-text').textContent =
            'Turn ' + proj.side + ' · ' + distStr;
        } else {
          chevron.style.display = 'none';
        }
      }

      // Reported accuracy is an estimate, so describe proximity rather than arrival.
      var near = gpsFresh() && Number.isFinite(dist) && dist >= 0 &&
        Number.isFinite(gpsAcc) && gpsAcc > 0 && dist + gpsAcc <= ARRIVE_RADIUS_M;
      proximity.hidden = !near;
      proximity.textContent = near ? 'Near ' + label : '';
      if (near && !arrived) {
        arrived = true;
        if (typeof onArrive === 'function') { try { onArrive(); } catch (e) {} }
      }

      setHud(bearingToTarget, dist, camera, proj);
    }

    function reportSuccess() {
      if (window.AnalyticsBridge && typeof window.AnalyticsBridge.arSessionSucceeded === 'function') {
        window.AnalyticsBridge.arSessionSucceeded();
      }
    }

    // The horizon measures gravity only. A route/GPS/compass-heading problem
    // does not change where the horizon lies in the live camera.
    function renderHorizon(pose, width, height, f) {
      if (!horizon) return null;
      var span = pose && !cameraError && !cameraPending && !orientationPending && !compassError
        ? horizonSpan(pose, width, height, f) : null;
      horizon.style.display = span ? 'block' : 'none';
      if (span) {
        var dx = span[1][0] - span[0][0], dy = span[1][1] - span[0][1];
        horizon.style.left = (width / 2 + (span[0][0] + span[1][0]) / 2) + 'px';
        horizon.style.top = (height / 2 + (span[0][1] + span[1][1]) / 2) + 'px';
        horizon.style.width = Math.hypot(dx, dy) + 'px';
        horizon.style.transform = 'translate(-50%, -50%) rotate(' + (Math.atan2(dy, dx) * 180 / Math.PI).toFixed(4) + 'deg)';
      }
      return span;
    }

    // True heading once a position gives declination, magnetic until then: indoors
    // there may be no fix, and a direction a few degrees off still orients a hiker.
    function renderOrientation() {
      var reliable = compassReliable();
      var approximate = !reliable && Number.isFinite(looseCompass) && Date.now() - looseAt <= 5000;
      var facing = reliable ? (trueCompass() == null ? smoothCompass : trueCompass()) : approximate ? looseCompass : null;
      orientationNote.style.display = approximate ? 'block' : 'none';
      var width = ov.clientWidth || window.innerWidth, height = ov.clientHeight || window.innerHeight;
      var pose = cameraPose();
      var f = width / (2 * Math.tan(fovDeg * Math.PI / 360));
      var span = renderHorizon(pose, width, height, f);
      directionLabels.forEach(function (item) {
        var ray = span && facing != null ? levelDirection(item.bearing - facing, pose) : null;
        var x = ray ? width / 2 + f * ray[0] : NaN, y = ray ? height / 2 - f * ray[1] : NaN;
        var shown = x >= 0 && x <= width && y >= 0 && y <= height;
        item.el.style.display = shown ? 'block' : 'none';
        if (shown) { item.el.style.left = x + 'px'; item.el.style.top = y + 'px'; }
      });
    }

    function renderCompass() {
      var reliable = compassReliable();
      var reading = compass.querySelector('.ar-compass-reading');
      var dial = compass.querySelector('.ar-compass-dial');
      dial.style.visibility = reliable ? 'visible' : 'hidden';
      if (!reliable) {
        reading.textContent = '—';
        compass.setAttribute('aria-label', 'Compass unavailable');
        return;
      }
      var trueHeading = trueCompass(), magnetic = trueHeading == null;
      var shown = magnetic ? smoothCompass : trueHeading;
      var heading = Math.round(shown) % 360;
      var direction = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(heading / 45) % 8];
      dial.style.transform = 'rotate(' + (-shown) + 'deg)';
      reading.textContent = direction + ' ' + heading + '°' + (magnetic ? ' mag' : '');
      compass.setAttribute('aria-label', 'Compass heading ' + direction + ', ' + heading + ' degrees' + (magnetic ? ' magnetic' : ''));
    }

    // Physical rear-camera tilt from the W3C Z-X-Y orientation matrix.
    // Raw gamma is not screen roll: at beta=90 the phone is upright for any gamma.
    // https://w3c.github.io/deviceorientation/#worked-example
    function cameraPose() {
      if (!Number.isFinite(beta) || !Number.isFinite(gamma) || Date.now() - poseAt > 5000) return null;
      var b = beta * Math.PI / 180, g = gamma * Math.PI / 180;
      var angle = screen.orientation && Number.isFinite(screen.orientation.angle)
        ? screen.orientation.angle : Number.isFinite(window.orientation) ? window.orientation : 0;
      var a = angle * Math.PI / 180;
      var deviceRightUp = -Math.cos(b) * Math.sin(g);
      var deviceTopUp = Math.sin(b);
      var rightUp = Math.cos(a) * deviceRightUp - Math.sin(a) * deviceTopUp;
      var topUp = Math.sin(a) * deviceRightUp + Math.cos(a) * deviceTopUp;
      var rearUp = -Math.cos(b) * Math.cos(g);
      return {
        pitch: Math.asin(Math.max(-1, Math.min(1, rearUp))) * 180 / Math.PI,
        roll: Math.atan2(rightUp, topUp) * 180 / Math.PI,
        rightUp: rightUp, topUp: topUp, rearUp: rearUp
      };
    }

    // The camera rays on the real horizon have zero height relative to gravity.
    // Intersect that line with the actual viewport; don't clamp a false horizon
    // onto the screen edge when the phone looks at the sky or the ground.
    function horizonSpan(pose, width, height, focal) {
      var hw = width / 2, hh = height / 2, pts = [];
      function add(x, y) {
        if (Math.abs(x) <= hw + 1e-5 && Math.abs(y) <= hh + 1e-5 &&
            !pts.some(function (p) { return Math.hypot(x - p[0], y - p[1]) < 1e-5; })) pts.push([x, y]);
      }
      if (hw <= 0 || hh <= 0) return null;
      var xFactor = pose.rightUp, yFactor = -pose.topUp, c = focal * pose.rearUp;
      if (Math.abs(yFactor) > 1e-6) {
        add(-hw, (xFactor * hw - c) / yFactor);
        add(hw, (-xFactor * hw - c) / yFactor);
      }
      if (Math.abs(xFactor) > 1e-6) {
        add((yFactor * hh - c) / xFactor, -hh);
        add((-yFactor * hh - c) / xFactor, hh);
      }
      return pts.length === 2 ? pts : null;
    }

    function levelDirection(offset, pose) {
      var o = offset * Math.PI / 180, p = pose.pitch * Math.PI / 180, r = pose.roll * Math.PI / 180;
      var side = Math.sin(o), forward = Math.cos(o), up = -forward * Math.sin(p), depth = forward * Math.cos(p);
      if (depth <= 1e-6) return null;
      return [(side * Math.cos(r) + up * Math.sin(r)) / depth,
        (up * Math.cos(r) - side * Math.sin(r)) / depth];
    }

    function validProjectionPose(pose) {
      return pose && pose.pitch >= -65 - 1e-6 && pose.pitch <= 20 + 1e-6 && Math.abs(pose.roll) <= 15 + 1e-6;
    }

    // The owner's rule: the trail line must show. When the position or the compass
    // cannot be trusted the line is still drawn from the last known fix, as a wide
    // faded band with the reason and the size of the doubt stated, never as a
    // confident thin line.
    function ageText(ms) {
      var seconds = Math.max(0, Math.round(ms / 1000));
      return seconds < 90 ? seconds + ' s' : Math.round(seconds / 60) + ' min';
    }
    function renderRoute() {
      marker.style.display = 'none'; chevron.style.display = 'none';
      proximity.hidden = true;
      accuracy.textContent = Number.isFinite(gpsAcc) && gpsAcc > 0
        ? 'GPS accuracy ±' + Math.ceil(gpsAcc) + ' m' : 'GPS accuracy unavailable';
      routePath.setAttribute('d', '');
      var terrainUsed = false;
      var fresh = !gpsMuted && gpsFresh() && Number.isFinite(gpsAcc) && gpsAcc > 0;
      var stepDoubt = anchor && reckon.walked > 0 ? anchor.accuracy + RECKON_DOUBT * reckon.walked : null;
      // Steps from the last good fix win over a weak or missing fix once they are the smaller doubt.
      var bySteps = stepDoubt != null && !goodFix() && (!fresh || stepDoubt < gpsAcc);
      var origin = bySteps ? Geo.offset(anchor, reckon.east, reckon.north) : fresh ? pos : lastFix;
      var steady = compassReliable();
      var north = bySteps ? anchor.declination : fresh ? declination : lastFix ? lastFix.declination : null;
      var facing = steady ? smoothCompass : Number.isFinite(looseCompass) && Date.now() - looseAt <= 5000 ? looseCompass : null;
      var doubts = [];
      if (bySteps) doubts.push('No good GPS. Estimating your position from ' + Geo.formatDistance(reckon.walked) +
        ' walked since your last good fix (±' + Math.ceil(stepDoubt) + ' m).');
      else if (origin && !fresh) doubts.push('No GPS now. Showing the trail from your last fix ' + ageText(Date.now() - lastFix.at) + ' ago' +
        (lastFix.accuracy > 0 ? ' (±' + Math.ceil(lastFix.accuracy) + ' m)' : '') + '. You may have moved.');
      else if (origin && gpsAcc > 25) doubts.push('GPS is weak here (±' + Math.ceil(gpsAcc) + ' m). The trail may be off by that much.');
      if (facing != null && !steady) doubts.push('Compass accuracy is low. The trail’s direction is approximate.');
      var problem = invalidTarget ? 'Invalid destination. Close AR and select a valid point.'
        : !mathReady ? 'Compass math module unavailable. Use the map or reopen the app.'
        : cameraError ? cameraError
        : cameraPending ? 'Camera request pending…'
        : compassError ? compassError
        : orientationPending ? 'Compass permission pending…'
        : !origin ? (gpsError || 'Waiting for a first GPS fix. The trail line needs one position to start from.')
        : facing == null ? 'Waiting for the compass. Move phone in a figure eight.'
        : north == null ? NO_DECLINATION : '';
      var pose = cameraPose();
      var width = ov.clientWidth || window.innerWidth, height = ov.clientHeight || window.innerHeight;
      renderHorizon(pose, width, height, width / (2 * Math.tan(fovDeg * Math.PI / 360)));
      if (!problem && !(goodFix() && compassReliable() && !gpsError))
        problem = gpsError || (!gpsFresh() ? "Waiting for a fresh GPS fix. Use the map." : !compassReliable() ? "Waiting for a reliable compass. Use the map." : "GPS accuracy is too low to project this route. Use the map.");
      if (!problem && !validProjectionPose(pose))
        problem = 'Lift or lower the camera and aim along the trail.';
      var uncertain = doubts.length > 0;
      routeSvg.setAttribute('class', 'ar-route' + (uncertain ? ' ar-route-uncertain' : ''));
      if (!problem) {
        // Camera direction must use the compass, never walking course: hikers can
        // look sideways while moving. Pitch moves the ground relative to the camera.
        var heading = Geo.norm360(facing + north);
        var from = uncertain ? origin : (snap.origin || origin);
        var drawn = Geo.projectTrailDetail(lines, from, heading, pose.pitch, ov.clientWidth, ov.clientHeight, fovDeg,
          function (latitude, longitude) { return Geo.sampleTerrain(latitude, longitude, terrain.gridAt); }, pose.roll);
        var d = drawn.d;
        terrainUsed = drawn.terrain && !!d;
        routePath.setAttribute('d', d);
        if (d) { if (!uncertain) reportSuccess(); }
        else problem = autoMapped ? 'The matched mapped trail is outside this camera view.' : pointToTrail(origin, heading);
      }
      qualifier.textContent = (terrainUsed ? TERRAIN_QUALIFIER : FLAT_QUALIFIER) +
        (uncertain ? ' Position or direction is uncertain.' : !problem && snap.origin ? ALIGNED_NOTE : '') +
        (autoMapped ? ' No destination guidance.' : '');
      banner.textContent = problem ? problem + (uncertain ? ' ' + doubts.join(' ') : '') : uncertain ? doubts.join(' ') : label;
      banner.style.display = 'block';
      setHud(null, null, facing == null || north == null ? null : Geo.norm360(facing + north));
    }

    // Out of drawing range: show which way the mapped trail is and how far, so the
    // camera view is never empty while a trail is selected.
    function pointToTrail(origin, heading) {
      var nearest = Geo.nearestOnLines(lines, origin);
      if (!nearest) return 'No mapped trail found near this position. Check the map.';
      var distance = Geo.formatDistance(nearest.distance);
      var proj = Geo.projectToScreen({ bearingToTarget: Geo.bearing(origin, nearest), heading: heading, fovDeg: fovDeg, width: ov.clientWidth });
      if (proj.onScreen && Number.isFinite(proj.x)) {
        marker.style.display = 'block';
        marker.style.left = proj.x + 'px';
        marker.style.top = (ov.clientHeight * MARKER_VERTICAL) + 'px';
        marker.querySelector('.ar-dist').textContent = distance;
      } else {
        chevron.style.display = 'flex';
        chevron.className = 'ar-chevron ' + proj.side;
        chevron.querySelector('.ar-chev-arrow').textContent = proj.side === 'right' ? '▶' : '◀';
        chevron.querySelector('.ar-chev-text').textContent = 'Turn ' + proj.side + ' · ' + distance;
      }
      return nearest.distance <= 100
        ? 'You are on or beside ' + label + '. Turn to face along the trail to see its line.'
        : label + ' is ' + distance + ' from here. The trail line appears within 100 m.';
    }

    function setHud(bearingToTarget, dist, heading, proj) {
      if (!debug) return;
      var pose = cameraPose();
      hud.innerHTML =
        row('Camera tilt', pose ? pose.pitch.toFixed(1) + '°' : 'Unavailable') +
        row('Side lean', pose ? pose.roll.toFixed(1) + '°' : 'Unavailable') +
        row('Screen rotation', String((screen.orientation && screen.orientation.angle) || window.orientation || 0) + '°') +
        row('Heading (true)', heading == null ? '—' : heading.toFixed(0) + '°') +
        row('Compass(mag)', rawCompass == null ? '—' : rawCompass.toFixed(0) + '°') +
        row('Declination', declination == null ? '—' : declination.toFixed(1) + '°') +
        (observation ? '' : row('Bearing→tgt', bearingToTarget == null ? '—' : bearingToTarget.toFixed(0) + '°') +
        row('Relative', proj ? proj.relative.toFixed(0) + '°' : '—') +
        row('Distance', dist == null ? '—' : Geo.formatDistance(dist))) +
        row('GPS acc', gpsAcc == null ? '—' : '±' + gpsAcc.toFixed(0) + ' m') +
        row('Walking direction from', turn.north != null && Date.now() - turn.at <= 2000 ? 'Gyroscope' : stepState === 'running' ? 'Compass' : '—') +
        (observation ? '' : row('Trail alignment offset', snap.origin ? snap.origin.distance.toFixed(1) + ' m' : '—') +
        '<div class="ar-fov"><span>FOV ' + fovDeg.toFixed(0) + '°</span>' +
        '<button data-fov="-1">−</button><button data-fov="1">+</button>' +
        '<span class="ar-fov-hint">calibrate so marker matches reality</span></div>');
      hud.insertAdjacentHTML('beforeend', '<div class="ar-fov"><button data-gps-test style="width:auto;padding:0 14px;font-size:22px">' +
        (gpsMuted ? 'Use GPS again' : 'Test without GPS') + '</button>' +
        '<span class="ar-fov-hint">Ignores GPS in this camera view so step tracking can be checked.</span></div>');
      hud.querySelector('[data-gps-test]').addEventListener('click', function () {
        gpsMuted = !gpsMuted;
        mapCourseFixes = []; pendingMapMatch = null;
        if (gpsMuted && !anchor && lastFix) anchor = lastFix;
        schedule();
      });
      hud.querySelectorAll('[data-fov]').forEach(function (b) {
        b.addEventListener('click', function () {
          fovDeg = Math.max(21, Math.min(119, fovDeg + parseFloat(b.dataset.fov)));
          setFov(fovDeg); schedule();
        });
      });
    }

    function close() {
      if (closed) return;
      closed = true;
      if (typeof unsubscribeRouteOwner === "function") { unsubscribeRouteOwner(); unsubscribeRouteOwner = null; }
      if (liveSignReader) liveSignReader.destroy();
      stopSteps();
      clearInterval(freshnessTimer);
      window.removeEventListener('resize', onResize);
      if (screenRotation) screenRotation.removeEventListener('change', onResize);
      else window.removeEventListener('orientationchange', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPagehide);
      cancelAnimationFrame(raf);
      window.removeEventListener('deviceorientationabsolute', onOrient, true);
      window.removeEventListener('deviceorientation', onOrient, true);
      clearOwnedWatch(watchId); watchId = null;
      if (stream) stream.getTracks().forEach(function (t) {
        t.removeEventListener && t.removeEventListener('ended', cameraEnded);
        t.removeEventListener && t.removeEventListener('mute', cameraMuted);
        t.removeEventListener && t.removeEventListener('unmute', cameraRecovered);
        t.stop();
      });
      if (activeClose === close) activeClose = null;
      if (ov.parentNode) ov.parentNode.removeChild(ov);
    }
  };

  function validCoordinate(value) {
    return !!value && Number.isFinite(value.latitude) && Math.abs(value.latitude) <= 90 &&
      Number.isFinite(value.longitude) && Math.abs(value.longitude) <= 180;
  }

  // Decoded zoom-13 terrain grids for the camera overlay, shared across launches.
  // Images use the slope layer's CORS URL, so offline area downloads serve them
  // without a network.
  function createTerrainLoader() {
    var URL_ROOT = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';
    var MAX_GRIDS = 16, RETRY_MS = 30000;
    var grids = new Map(), pending = new Map(), failedAt = new Map();
    function load(tile) {
      var key = tile.z + '/' + tile.x + '/' + tile.y;
      if (grids.has(key)) {
        var grid = grids.get(key);
        grids.delete(key); grids.set(key, grid);   // keep tiles around the hiker newest
        return Promise.resolve(grid);
      }
      if (pending.has(key)) return pending.get(key);
      // A GPS fix arrives about every second; don't re-request a missing tile each time.
      if (Date.now() - (failedAt.has(key) ? failedAt.get(key) : -Infinity) < RETRY_MS) return Promise.resolve(null);
      var loading = new Promise(function (resolve) {
        var img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () {
          try {
            var canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
            var ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, 256, 256);
            resolve(window.Geo.decodeTerrarium(ctx.getImageData(0, 0, 256, 256).data));
          } catch (e) { resolve(null); }
        };
        img.onerror = function () { resolve(null); };
        // The iOS app has no service worker, so a saved terrain tile is read here.
        var remote = URL_ROOT + key + '.png';
        var source = window.OfflineTiles && window.OfflineTiles.tileSource;
        (source ? source(remote) : Promise.resolve(remote)).then(
          function (src) { img.src = src; }, function () { img.src = remote; });
      }).then(function (decoded) {
        pending.delete(key);
        if (!decoded) { failedAt.set(key, Date.now()); return null; }
        grids.set(key, decoded);
        if (grids.size > MAX_GRIDS) grids.delete(grids.keys().next().value);
        return decoded;
      });
      pending.set(key, loading);
      return loading;
    }
    return {
      // Every tile the 100 m projection radius needs, including bilinear neighbours.
      ensure: function (latitude, longitude) {
        return Promise.all(window.Geo.terrainTiles(latitude, longitude, latitude, longitude, 110).map(load));
      },
      gridAt: function (z, x, y) { return grids.get(z + '/' + x + '/' + y) || null; }
    };
  }

  // ---- helpers --------------------------------------------------------------
  function el(tag, cls) { var e = document.createElement(tag); if (cls) e.className = cls; return e; }
  function row(k, v) { return '<div class="ar-row"><span>' + k + '</span><b>' + v + '</b></div>'; }

  function injectStyles() {
    if (document.getElementById('ar-styles')) return;
    var s = document.createElement('style'); s.id = 'ar-styles';
    s.textContent =
      '.ar-overlay{position:fixed;inset:0;z-index:3000;background:#000;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}' +
      '.ar-video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}' +
      '.ar-route{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden}.ar-route path{fill:none;stroke:#58f4b3;stroke-width:9;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 2px 3px #000)}' +
      '.ar-marker{position:absolute;transform:translate(-50%,-100%);text-align:center;pointer-events:none;transition:left .08s linear}' +
      '.ar-pin{line-height:1;filter:drop-shadow(0 2px 4px rgba(0,0,0,.6))}.ar-pin img{width:38px;height:38px;filter:invert(1)}' +
      '.ar-card{display:inline-block;margin-top:2px;background:#fff;color:#000;border:2px solid #000;border-radius:10px;padding:6px 10px}' +
      '.ar-label{font-size:26px;font-weight:700}' +
      '.ar-dist{font-size:24px;opacity:1;margin-top:1px}' +
      '.ar-chevron{position:absolute;top:42%;transform:translateY(-50%);display:none;flex-direction:column;align-items:center;color:#fff;gap:6px;pointer-events:none}' +
      '.ar-chevron.left{left:18px}.ar-chevron.right{right:18px}' +
      '.ar-chev-arrow{font-size:46px;line-height:1;filter:drop-shadow(0 2px 4px rgba(0,0,0,.7));animation:arpulse 1.1s ease-in-out infinite}' +
      '.ar-chev-text{background:#fff;color:#000;border:2px solid #000;border-radius:8px;padding:10px 14px;font-size:24px;font-weight:700;max-width:75vw}' +
      '@keyframes arpulse{0%,100%{transform:translateX(0);opacity:.85}50%{transform:translateX(4px);opacity:1}}' +
      '.ar-chevron.left .ar-chev-arrow{animation-name:arpulseL}@keyframes arpulseL{0%,100%{transform:translateX(0);opacity:.85}50%{transform:translateX(-4px);opacity:1}}' +
      '.ar-banner{position:absolute;left:16px;right:110px;top:calc(env(safe-area-inset-top,0px) + 14px);background:#fff;color:#000;border:2px solid #000;padding:12px 14px;border-radius:14px;font-size:24px;font-weight:700;line-height:1.4;overflow-wrap:anywhere;max-height:35%;overflow-y:auto;box-sizing:border-box}' +
      '.ar-confidence{position:absolute;left:16px;right:16px;bottom:calc(env(safe-area-inset-bottom,0px) + 98px);padding:14px 16px;background:#fff;color:#000;border:2px solid #000;border-radius:14px;font-size:26px;font-weight:700;pointer-events:none}' +
      '.ar-route-uncertain path{stroke-width:44;opacity:.45}' +
      '.ar-horizon{position:absolute;z-index:1;height:2px;transform-origin:center;background:rgba(255,255,255,.9);box-shadow:0 0 4px #000;pointer-events:none}' +
      '.ar-direction{position:absolute;z-index:1;transform:translate(-50%,-130%);padding:2px 10px;border-radius:12px;background:rgba(0,0,0,.6);color:#fff;font-size:26px;font-weight:800;pointer-events:none}' +
      '.ar-direction-north{background:#58f4b3;color:#000}' +
      '.ar-orientation-note{position:absolute;z-index:1;left:16px;right:110px;top:calc(env(safe-area-inset-top,0px) + 14px);padding:8px 12px;border-radius:12px;background:rgba(0,0,0,.7);color:#fff;font-size:18px;font-weight:700;pointer-events:none}' +
      '.ar-observation .ar-confidence{max-height:38%;overflow-y:auto;box-sizing:border-box;pointer-events:auto;font-size:18px;padding:10px 12px}.ar-observation .ar-banner{position:static;max-height:none;padding:0;margin:0 0 8px;border:0;border-radius:0;font-size:18px}.ar-observation .ar-qualifier{font-size:18px}.ar-observation .ar-hud{top:94px;bottom:calc(38% + env(safe-area-inset-bottom,0px) + 110px)}' +
      '.ar-walk{font-size:20px;font-weight:700;margin-top:6px;line-height:1.35}' +
      '.ar-live-sign{margin-top:.5rem;pointer-events:auto}.ar-live-sign-button{min-height:2.75rem;padding:.3rem .625rem;border:1px solid #40514d;border-radius:.5rem;background:#eefbf4;color:#111;font:inherit;font-size:1rem}.ar-live-sign-text{margin:.4rem 0 0;font-size:1rem;overflow-wrap:anywhere}' +
      '.ar-map-choices:not([hidden]){display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;pointer-events:auto}.ar-map-choices button{min-height:44px;padding:6px 10px;border:1px solid #40514d;border-radius:9px;background:#eefbf4;color:#111;font:inherit;font-size:16px}' +
      '.ar-proximity{font-weight:700;margin-bottom:6px}.ar-qualifier{font-size:22px;font-weight:600;margin-top:8px;line-height:1.45}' +
      '.ar-btn{position:absolute;z-index:2;width:64px;height:64px;display:grid;place-items:center;padding:0;border-radius:50%;border:3px solid #000;background:#fff;color:#000;font-size:34px;font-weight:700;line-height:1;cursor:pointer;touch-action:manipulation}' +
      '.ar-close{top:calc(env(safe-area-inset-top,0px) + 14px);right:18px}' +
      '.ar-debug{bottom:calc(env(safe-area-inset-bottom,0px) + 18px);left:18px}' +
      '.ar-map-fallback{right:18px;bottom:calc(env(safe-area-inset-bottom,0px) + 18px);width:auto;min-width:158px;max-width:calc(100% - 116px);padding:0 18px;border-radius:32px;font-size:22px;line-height:1.2}' +
      '.ar-compass{position:absolute;z-index:1;top:calc(env(safe-area-inset-top,0px) + 94px);right:12px;width:88px;padding:10px 4px;border-radius:18px;background:#fff;color:#000;border:2px solid #000;text-align:center;pointer-events:none;box-sizing:border-box}' +
      '.ar-compass-dial{position:relative;width:60px;height:60px;margin:0 auto 8px;border:2px solid #000;border-radius:50%;box-sizing:border-box}.ar-compass-north{position:absolute;top:0;left:0;right:0;font-size:22px;font-weight:800;line-height:22px}.ar-compass-needle{position:absolute;top:22px;left:0;right:0;color:#000;font-size:26px;line-height:28px}.ar-compass-reading{display:block;font-size:22px;line-height:1.4;font-variant-numeric:tabular-nums}' +
      '.ar-hud{position:absolute;left:16px;right:16px;top:calc(env(safe-area-inset-top,0px) + 260px);bottom:calc(env(safe-area-inset-bottom,0px) + 98px);overflow:auto;display:none;background:#fff;color:#000;border:2px solid #000;border-radius:14px;padding:16px;font-size:22px;line-height:1.5;font-variant-numeric:tabular-nums}' +
      '.ar-row{display:flex;justify-content:space-between;gap:14px;padding:3px 0}.ar-row b{color:#000}' +
      '.ar-fov{margin-top:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}' +
      '.ar-fov button{width:56px;height:56px;border-radius:10px;border:3px solid #000;background:#fff;color:#000;font-size:30px;cursor:pointer}' +
      '.ar-fov-hint{flex-basis:100%;font-size:22px;line-height:1.4}';
    document.head.appendChild(s);
  }
})();
