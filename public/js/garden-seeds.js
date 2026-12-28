/*
 * Trellis demo seed gardens (board #722).
 *
 * Three fresh, original public-garden snapshots in the contract
 * shape defined by garden-import.js / NOTES.md, so a freshly
 * deployed Trellis has something worth browsing, searching and
 * planting before real gardeners publish. This file is source data
 * only: nothing here publishes itself. At deploy time the owner (or
 * Codex, on the owner's instruction) submits each snapshot unchanged
 * to the backend publish/admin path, which upserts by gardenId and
 * stamps publishedAt — see NOTES.md "Seed gardens at deploy".
 *
 * Ids are stable seed ids (not UUIDs) so re-publishing updates the
 * same public garden instead of duplicating it; planting remaps
 * every id anyway. No build step: browser global
 * window.TrellisGardenSeeds, Node module.exports for tests.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisGardenSeeds = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var AUTHOR = { id: 'trellis-seeds', displayName: 'Trellis demo gardeners' };

  // notes: [key, title, body, color, x, y] — first note is the root.
  // links: [kind, fromKey, toKey, tieNote].
  function makeGarden(spec) {
    var notes = {};
    spec.notes.forEach(function (entry, index) {
      var id = spec.gardenId + '-' + entry[0];
      notes[id] = {
        id: id,
        title: entry[1],
        body: entry[2],
        color: entry[3],
        x: entry[4],
        y: entry[5],
        pinned: index === 0,
        collapsed: false,
        createdAt: 0,
        updatedAt: 0,
      };
    });
    var links = {};
    spec.links.forEach(function (entry) {
      var fromId = spec.gardenId + '-' + entry[1];
      var toId = spec.gardenId + '-' + entry[2];
      var a = fromId;
      var b = toId;
      if (entry[0] === 'opposition' && a > b) {
        a = toId;
        b = fromId;
      }
      // JSON-tuple canonical link id (board #774).
      var id = JSON.stringify([entry[0], a, b]);
      links[id] = {
        id: id,
        kind: entry[0],
        fromId: a,
        toId: b,
        tieNote: entry[3],
      };
    });
    return {
      v: 1,
      kind: 'trellis-garden',
      gardenId: spec.gardenId,
      title: spec.title,
      description: spec.description,
      tags: spec.tags.slice(),
      author: { id: AUTHOR.id, displayName: AUTHOR.displayName },
      attribution:
        'Demo garden "' + spec.title + '" from the Trellis seed ' +
        'collection, planted as your own copy to edit freely.',
      publishedAt: null,
      rootId: spec.gardenId + '-' + spec.notes[0][0],
      theme: null,
      notes: notes,
      links: links,
    };
  }

  var SEED_GARDENS = [
    makeGarden({
      gardenId: 'seed-city-trees',
      title: 'How a City Learns to Breathe',
      description:
        'Urban trees as climate infrastructure: shade, stormwater, ' +
        'species choice and the slow work of keeping a street canopy alive.',
      tags: ['urban-forestry', 'climate', 'cities', 'trees'],
      notes: [
        ['root', 'A street tree is infrastructure',
          'A mature street tree cools the pavement under it by several ' +
          'degrees, slows rain before it reaches the drain, and gives a ' +
          'block a reason to be walked rather than driven. Planting one ' +
          'is the cheap part; the garden below is about everything after.',
          'leaf', 0, 0],
        ['shade', 'Shade is a public service',
          'Canopy cover tracks income in most cities: wealthier streets ' +
          'are leafier and measurably cooler in a heatwave. A planting ' +
          'plan that starts with the hottest, least shaded blocks is ' +
          'climate policy and fairness policy at the same time.',
          'butter', -420, 220],
        ['water', 'Roots drink the storm',
          'A tree pit with enough soil volume acts like a sponge, ' +
          'holding the first flush of a storm that would otherwise ' +
          'flood the gutter. Compacted soil defeats this completely, ' +
          'which is why soil cells under pavements matter more than ' +
          'the species list.',
          'dew', 0, 240],
        ['species', 'Choose for the street you have',
          'Salt spray, reflected heat, overhead wires and a two-metre ' +
          'verge rule out half the catalogue before beauty gets a vote. ' +
          'Diversity is insurance: a street planted with one species ' +
          'can lose its whole canopy to a single pest.',
          'petal', 420, 220],
        ['fast', 'Fast shade, short life',
          'Quick-growing species close a canopy in five years and ' +
          'often decline in twenty-five. They are a good answer when a ' +
          'neighbourhood needs relief now and accepts a replanting ' +
          'cycle as part of the deal.',
          'lilac', -620, 460],
        ['slow', 'Slow oaks, long memory',
          'An oak planted today is shade for people not yet born. Slow ' +
          'trees ask a city to spend money on a benefit it will not ' +
          'fully collect, which is exactly the kind of decision ' +
          'canopy plans exist to protect.',
          'leaf', -220, 470],
        ['care', 'The first three summers decide',
          'Most street trees die young, of thirst. A watering bag, a ' +
          'mulch ring kept clear of the trunk, and one named neighbour ' +
          'who notices wilting in August do more than any planting-day ' +
          'ceremony.',
          'clay', 180, 470],
        ['measure', 'Count survival, not plantings',
          'Cities love announcing trees planted. The honest number is ' +
          'trees alive and growing five years later, mapped against ' +
          'the heat map that justified planting them.',
          'dew', 560, 460],
      ],
      links: [
        ['branch', 'root', 'shade', 'why canopy matters'],
        ['branch', 'root', 'water', 'the hidden plumbing'],
        ['branch', 'root', 'species', 'picking the cast'],
        ['branch', 'species', 'fast', 'one strategy'],
        ['branch', 'species', 'slow', 'the other strategy'],
        ['branch', 'root', 'care', 'keeping them alive'],
        ['branch', 'care', 'measure', 'proof it worked'],
        ['opposition', 'fast', 'slow',
          'relief now versus canopy for a century'],
      ],
    }),

    makeGarden({
      gardenId: 'seed-night-sky',
      title: 'The Night Sky, One Constellation at a Time',
      description:
        'A beginner stargazing path: dark adaptation, finding north, ' +
        'seasonal constellations, binoculars before telescopes, and ' +
        'keeping an observing log.',
      tags: ['astronomy', 'stargazing', 'beginners', 'night-sky'],
      notes: [
        ['root', 'Start with your eyes, not equipment',
          'Everything in this garden assumes no telescope and no ' +
          'budget. The night sky rewards patience and dark skies far ' +
          'more than gear, and the first skill is simply staying out ' +
          'long enough to see it properly.',
          'lilac', 0, 0],
        ['dark', 'Give your eyes twenty minutes',
          'Dark adaptation is slow chemistry: after twenty minutes ' +
          'away from white light you see stars that were invisible at ' +
          'minute two. A red torch, or a phone dimmed to its lowest, ' +
          'protects the adaptation you have earned.',
          'dew', -420, 220],
        ['north', 'Find north from the Plough',
          'The two pointer stars at the end of the Plough (the Big ' +
          'Dipper) aim straight at Polaris, the North Star. Once north ' +
          'is fixed, every other constellation becomes a direction ' +
          'and a season instead of a random pattern.',
          'butter', 0, 240],
        ['seasons', 'The sky has seasons',
          'Orion owns winter evenings, Scorpius hugs the summer ' +
          'horizon, and the Summer Triangle bridges the warm months. ' +
          'Learning one constellation per season beats memorising a ' +
          'chart, because you watch it wheel overhead week by week.',
          'petal', 420, 220],
        ['binoculars', 'Binoculars before telescopes',
          'A pair of 10x50 binoculars shows the moons of Jupiter, ' +
          'lunar craters and whole star fields, with no setup and no ' +
          'alignment. Most beginners who quit bought magnification ' +
          'before they bought field of view.',
          'leaf', -560, 460],
        ['telescope', 'When a telescope earns its keep',
          'A telescope is for planets, double stars and faint nebulae ' +
          'you already know how to find. Aperture gathers light; a ' +
          'wobbly mount throws it away. Borrow one from a local ' +
          'astronomy club before buying.',
          'clay', -160, 470],
        ['pollution', 'Light pollution is a place, not a fate',
          'From a city centre you may see a few hundred stars; an ' +
          'hour away, thousands, plus the Milky Way as a structure ' +
          'instead of a rumour. A dark-sky map and one trip a season ' +
          'change what astronomy means.',
          'lilac', 240, 470],
        ['log', 'Keep an observing log',
          'Date, place, what you found, what fooled you. A log turns ' +
          'vague memories into a skill: next year you will re-find in ' +
          'minutes what took an hour, and you will know exactly which ' +
          'notes to trust.',
          'dew', 600, 460],
      ],
      links: [
        ['branch', 'root', 'dark', 'the first skill'],
        ['branch', 'root', 'north', 'your compass'],
        ['branch', 'north', 'seasons', 'then the calendar'],
        ['branch', 'root', 'binoculars', 'first instrument'],
        ['branch', 'binoculars', 'telescope', 'only when ready'],
        ['branch', 'dark', 'pollution', 'protecting the dark'],
        ['branch', 'root', 'log', 'remembering it all'],
        ['opposition', 'binoculars', 'telescope',
          'wide and easy versus deep and fiddly'],
      ],
    }),

    makeGarden({
      gardenId: 'seed-fermentation',
      title: 'Fermentation for the Patient Cook',
      description:
        'Salt, time and microbes: sourdough, kimchi and yogurt ' +
        'explained as one idea with three kitchens, plus the safety ' +
        'rules that make wild fermentation calm instead of scary.',
      tags: ['cooking', 'fermentation', 'food-science', 'sourdough'],
      notes: [
        ['root', 'Fermentation is farming you can eat',
          'Every ferment is a tiny farm: you set the conditions, ' +
          'microbes do the work, and time turns cabbage, milk or flour ' +
          'into something more flavourful and longer-keeping than what ' +
          'you started with.',
          'clay', 0, 0],
        ['salt', 'Salt is the gatekeeper',
          'Salt at two percent by weight slows the microbes you do ' +
          'not want and barely inconveniences the lactic-acid bacteria ' +
          'you do. Weigh it; spoon measures wander enough to matter ' +
          'at the margins.',
          'butter', -420, 220],
        ['temperature', 'Temperature sets the tempo',
          'Warm kitchens ferment fast and funky, cool ones slow and ' +
          'clean. The same kimchi is a different food at 18 degrees ' +
          'than at 26, so the recipe is really a temperature with ' +
          'ingredients attached.',
          'petal', 0, 240],
        ['sourdough', 'Sourdough: a starter is a pet',
          'A starter is a stable partnership of wild yeast and ' +
          'bacteria kept alive by regular feeding. It forgives a ' +
          'week in the fridge and punishes a month on the counter, ' +
          'exactly like the pet it is.',
          'leaf', 420, 220],
        ['kimchi', 'Kimchi: salt, spice, patience',
          'Salted cabbage, chilli, garlic and time. The jar bubbles, ' +
          'the brine turns tangy, and the flavour deepens for weeks. ' +
          'Taste as it goes; your palate is the instrument, the ' +
          'calendar is only a suggestion.',
          'clay', -560, 460],
        ['yogurt', 'Yogurt: the gentlest ferment',
          'Warm milk plus a spoonful of live yogurt, held cosy for ' +
          'hours, sets into more yogurt. It is the best first ferment ' +
          'because the feedback loop is one afternoon, not one week.',
          'dew', -160, 470],
        ['wild', 'Wild cultures, house flavour',
          'Catching microbes from flour, cabbage leaves and kitchen ' +
          'air gives a ferment a sense of place no packet can match. ' +
          'It also varies, and learning to read that variation is ' +
          'most of the craft.',
          'lilac', 240, 470],
        ['safety', 'Safety rules that actually matter',
          'Clean jars, produce kept under brine, and a nose you ' +
          'trust. Fuzzy mould in colours, slime, or a smell that ' +
          'makes you step back means compost, not courage. Acid is ' +
          'the preservative; when in doubt, measure or discard.',
          'butter', 600, 460],
      ],
      links: [
        ['branch', 'root', 'salt', 'the main lever'],
        ['branch', 'root', 'temperature', 'the other lever'],
        ['branch', 'root', 'sourdough', 'flour kitchen'],
        ['branch', 'root', 'kimchi', 'cabbage kitchen'],
        ['branch', 'root', 'yogurt', 'milk kitchen'],
        ['branch', 'sourdough', 'wild', 'where starters come from'],
        ['branch', 'salt', 'safety', 'why the rules work'],
        ['opposition', 'wild', 'yogurt',
          'caught cultures versus a bought starter'],
      ],
    }),
  ];

  return {
    AUTHOR: { id: AUTHOR.id, displayName: AUTHOR.displayName },
    SEED_GARDENS: SEED_GARDENS,
  };
});
