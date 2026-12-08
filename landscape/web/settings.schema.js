// UTXO Timelapse Landscape: settings schema (contract: landscape/SPEC.md section 7).
//
// One declarative list drives the settings panel, the store (validation, presets, URL,
// JSON, localStorage) and every consumer's uniform/node updates. Pure module: no DOM,
// no three.js, safe to import from Node tests and workers.
//
// Entry fields
//   id            'group.name'; consumers use exactly these ids
//   group         'color' | 'amp' | 'geo' | 'light' | 'fx' | 'camera' | 'display'
//   section       sub-heading inside the group (panel layout only)
//   label         short UI label
//   type          'number' | 'int' | 'bool' | 'enum' | 'color' | 'gradient' | 'file'
//   min, max      numeric range; stored values are clamped to it
//   step          UI step hint (the store does not snap to it)
//   scale         'linear' | 'log' slider mapping; logMin is the smallest positive slider
//                 value for log entries whose min is 0 (the far left of the slider is 0)
//   options       allowed values of an 'enum' (strings, or numbers such as [1, 2, 4]);
//                 optionLabels maps value -> UI text
//   default       value used when a preset does not specify the id
//   unit          display unit (tooltips)
//   webgpu        true: needs the WebGPU backend (compute). On WebGL2 the panel disables
//                 the control and the store forces booleans to false. webgpuOptions lists
//                 enum options that need WebGPU; the store replaces them with fallback.
//   rebuild       cost of a change, informative for the UI: 'none' (uniform or texture
//                 update), 'material' (shader recompile), 'terrain' (geometry or buffers),
//                 'post' (RenderPipeline rebuild), 'shadows' (shadow maps or cascades),
//                 'renderer' (canvas or renderer reconfiguration), 'worker' (sent to the
//                 replay worker, which repacks tiles)
//   url           true: written to the share URL when it differs from the preset
//   preset        false: a personal preference that presets never change and that does
//                 not turn the preset into 'Custom' (camera, HUD toggles, LUT file)
//   capMax        capabilities key that can lower max at run time (for example
//                 view.capabilities.maxTileBudget)
//   maxStops      'gradient': maximum number of stops
//   accept        'file': accepted file extensions
//   help          one-line explanation with units and semantics
//   needs         conditions under which the setting changes the image, from NEEDS below:
//                 [{id, is | ne | gt | notNull}, ...] must all hold; {any: [...]} holds when
//                 one of its conditions does. Only the panel reads it (it dims settings that
//                 have no effect); validation and consumers ignore it.
//
// Value formats: colours are lowercase '#rrggbb' strings; gradients are frozen arrays of
// 2..16 frozen stops {t: 0..1 (4 decimals), color: '#rrggbb'} sorted by t; files are
// null or a frozen {name, text} object (the .cube text, kept in memory and in JSON
// exports, never in the URL).

export const GROUPS = Object.freeze([
  Object.freeze({ id: 'color', label: 'Colour' }),
  Object.freeze({ id: 'amp', label: 'Amplification' }),
  Object.freeze({ id: 'geo', label: 'Geometry' }),
  Object.freeze({ id: 'light', label: 'Lighting' }),
  Object.freeze({ id: 'fx', label: 'Effects' }),
  Object.freeze({ id: 'camera', label: 'Camera' }),
  Object.freeze({ id: 'display', label: 'Display' }),
  Object.freeze({ id: 'owners', label: 'Owners' }),
  Object.freeze({ id: 'tx', label: 'Transactions' }),
]);

export const TYPES = Object.freeze(['number', 'int', 'bool', 'enum', 'color', 'gradient', 'file']);

export const REBUILD_CLASSES = Object.freeze({
  none: 'Updates live (uniform or texture)',
  material: 'Recompiles the terrain material (short stall)',
  terrain: 'Rebuilds terrain geometry or buffers',
  post: 'Rebuilds the post-processing pipeline (short stall)',
  shadows: 'Rebuilds shadow maps',
  renderer: 'Reconfigures the canvas or renderer',
  worker: 'Sent to the replay worker, which repacks resident tiles',
});

// Two preset axes. A look sets the appearance (palette, light, sky, cell shape and the
// effects that define it); a quality tier sets the cost (resolution, anti-aliasing, shadow
// maps, sample counts, detail). The base value of a setting is the look's value, else the
// quality tier's, else the schema default. Startup: look Landscape at quality High. On WebGL2
// quality stops at High. Users can also save their own presets (settings.js), each a
// built-in look, a quality and the settings they changed.
export const QUALITY_ORDER = Object.freeze(['Performance', 'Balanced', 'High', 'Ultra', 'Extreme']);
export const STARTUP_PRESET = 'High';
export const WEBGL2_MAX_PRESET = 'High';
export const LOOKS = Object.freeze(['Landscape', 'BitcoinTimelapse.com', 'Daylight', 'Golden hour', 'Earth', 'Whales',
  'Pulse', 'Outputs', 'Money map', 'Linear', 'Paper']);
// Earlier names of looks. Links, exports, saved settings and saved looks that use one open the
// look it names now; the store writes only the current name. Neon night (October 13 and 14,
// 2026) was removed; its links open Pulse, the other night look.
export const LOOK_ALIASES = Object.freeze({ Film: 'BitcoinTimelapse.com', 'Neon night': 'Pulse' });
export const DEFAULT_LOOK = 'Landscape';
export const PRESET_NAMES = Object.freeze([...LOOKS, ...QUALITY_ORDER]);

export const QUALITY_INFO = Object.freeze({
  Performance: '75% resolution, FXAA, no shadows or ambient occlusion, bloom with 4 mips, 64 resident tiles, coarser terrain detail (6 px per cell) and 8-sided cylinders only close to the camera (cells 12 px wide or more, at most 250,000).',
  Balanced: 'Native resolution, SMAA, two 2048 PCF shadow cascades (the whale rows cast none), SSAO with 8 samples, bloom, 160 resident tiles and cylinders where cells are 6 px wide or more.',
  High: 'Startup quality (schema defaults): native resolution, SMAA, three 2048 PCF shadow cascades, SSAO with 16 samples, bloom, fog, sky, stars, 225 resident tiles and 12-sided cylinders where cells are 4 px wide or more.',
  Ultra: 'High plus three 4096 shadow cascades, volumetric light (32 steps), god rays, and bicubic smoothing (applies once Subdivision is raised). At 4K on an M4 Max: 60 fps in the overview, about 35 to 40 fps among cylinders (about 60 with Column cells off).',
  Extreme: 'Deliberately GPU-bound, for GPUs beyond an M4 Max: Ultra plus a fourth shadow cascade, 2x supersampling under SMAA, softer shadows (softness 1.5), SSAO with 32 samples, SSR, 64 volumetric steps, subdivision 2, finer detail (2 px per cell, 320 resident tiles) and up to 2M cylinders. At 4K on an M4 Max: about 55 fps in the overview, 13 to 15 fps among cylinders.',
});

export const LOOK_INFO = Object.freeze({
  Landscape: 'The default look: film palette colours in the blue hour just after sunset, the afterglow on the walls that face it and the first stars out, with light haze, shadows, bloom and cylinder columns near the camera.',
  'BitcoinTimelapse.com': 'The film at bitcointimelapse.com: its unlit colours, weighted density through the film palette (white-hot whale rows at 10 BTC and above), stepped cells instead of cylinders, black background and ground; no grid, lighting, shadows, fog, sky, tone mapping or post effects. Matches the film colour at equal density. Heat glow and flashes still appear during playback, like the activity flashes in the film, and are zero right after a seek.',
  Daylight: 'Midday: a high white sun in a pale blue sky, crisp shadows and the viridis palette, with no glow, so the relief reads like a map.',
  'Golden hour': 'Sunset from the tip side: a low orange sun, long shadows, thick warm haze, light shafts toward the sun and the inferno palette.',
  Earth: 'A summer morning over an atlas: a low sun from the genesis side, mist that pales the distance, and a sea that runs to the horizon; land from sand on the sparsest cells through brown earth (about 5 per cell) to green from about 10, the busiest quarter of the land, on a smooth surface; whale rows stay green.',
  Whales: 'Sunrise over the BTC held in each cell instead of the number of outputs: the large-amount rows tower over the dust, twice as tall, and the magma palette runs to white on the biggest holdings.',
  Pulse: 'A dim grey landscape where activity shows: spends flash amber and their glow lingers for hundreds of blocks. Press Play to watch the chain breathe.',
  Outputs: 'Height and colour by the number of outputs in each cell, cividis, square boxes under a white sun with no sky, haze or glow, so dust rows and large holdings are compared by count alone.',
  'Money map': 'Height by the number of outputs, colour by the BTC they hold: grey below 1 BTC per cell, then violet, red and orange to pale yellow at 2,000 BTC. Tall grey bars are many small outputs; the colour shows where the money is.',
  Linear: 'Height in proportion to weighted density (100,000 stands 40 units tall, 2,500 stands 1), so proportions are true: nearly everything lies flat, the densest dust cells (about 148,000 at the tip) rise as walls about 60 units high, and the largest holdings barely leave the floor; film colours still show density.',
  Paper: 'A white page for figures: light grey to black ink by density, soft shadows, red spend flashes, grid and now plane, nothing else.',
});

export const PRESET_INFO = Object.freeze({ ...LOOK_INFO, ...QUALITY_INFO });

export const DEFAULT_GRADIENT = Object.freeze([
  Object.freeze({ t: 0, color: '#08142b' }),
  Object.freeze({ t: 0.3, color: '#1b6ca8' }),
  Object.freeze({ t: 0.55, color: '#35d0ba' }),
  Object.freeze({ t: 0.8, color: '#f9d64a' }),
  Object.freeze({ t: 1, color: '#ffffff' }),
]);

const MEASURE_LABELS = { density: 'Weighted density', count: 'Output count', value: 'BTC value' };

const ENTRIES = [
  // Colour: palette
  { id: 'color.palette', section: 'Palette', label: 'Palette', type: 'enum',
    options: ['film', 'turbo', 'viridis', 'inferno', 'magma', 'plasma', 'cividis', 'earth', 'ember', 'grey', 'custom'],
    optionLabels: { film: 'Film', turbo: 'Turbo', viridis: 'Viridis', inferno: 'Inferno', magma: 'Magma',
      plasma: 'Plasma', cividis: 'Cividis', earth: 'Earth', ember: 'Ember', grey: 'Grey', custom: 'Custom gradient' },
    default: 'film',
    help: 'Colour map. Film is the film palette (site/assets/palettes.json base, with the white-hot variant on whale rows). Earth runs from sand through brown earth to green. Ember runs from ash grey through violet and red to pale yellow, so the bottom of the scale stays neutral.' },
  { id: 'color.gradient', section: 'Palette', label: 'Custom gradient', type: 'gradient', maxStops: 16,
    default: DEFAULT_GRADIENT,
    help: 'Stops {t 0..1, colour} used when Palette is Custom gradient: 2 to 16 stops, sorted by t, interpolated in sRGB like the panel preview.' },
  { id: 'color.reverse', section: 'Palette', label: 'Reverse palette', type: 'bool', default: false,
    help: 'Flip the palette end to end (applies to the white-hot variant too).' },

  // Colour: transfer
  { id: 'color.measure', section: 'Transfer', label: 'Colour measure', type: 'enum',
    options: ['height', 'density', 'count', 'value'],
    optionLabels: { height: 'Same as height', ...MEASURE_LABELS },
    default: 'height', rebuild: 'worker',
    help: 'Value that drives colour. Same as height follows Amplification > Measure. Values are per L0 cell (coarser levels show the mean).' },
  { id: 'color.offset', section: 'Transfer', label: 'Log offset', type: 'number',
    min: 0.0001, max: 10000, step: 0.0001, scale: 'log', default: 30,
    help: 't = (ln(v + o) - ln(1 + o)) / (ln(U + o) - ln(1 + o)), clamped to 0..1. Larger o compresses the low end. Film: 30.' },
  { id: 'color.upper', section: 'Transfer', label: 'Upper limit', type: 'number',
    min: 1.01, max: 10000000, step: 0.01, scale: 'log', default: 500,
    help: 'Colour value U that reaches the top of the palette. Film: 500.' },
  { id: 'color.gamma', section: 'Transfer', label: 'Transfer gamma', type: 'number',
    min: 0.2, max: 5, step: 0.01, scale: 'log', default: 1,
    help: 'Exponent applied to t before the palette lookup; below 1 brightens low values. Film: 1.' },
  { id: 'color.whiteHot', section: 'Transfer', label: 'White-hot whale rows', type: 'bool', default: true,
    help: 'Use the white-hot palette variant on rows at or above the whale threshold, as the film does.' },
  { id: 'color.whiteHotBTC', section: 'Transfer', label: 'Whale threshold (BTC)', type: 'number',
    min: 0.00000001, max: 100000, step: 0.00000001, scale: 'log', default: 10, unit: 'BTC',
    help: 'Rows whose amounts are at least this many BTC count as whale rows (white-hot palette, the whale height multiplier and Stepped whale rows). Film: 10 BTC.' },

  // Colour: scene colours
  { id: 'color.background', section: 'Scene colours', label: 'Background', type: 'color', default: '#05070c',
    help: 'Clear colour behind the landscape; the sky gradient covers it when Sky is on. Film: black.' },
  { id: 'color.ground', section: 'Scene colours', label: 'Empty cells', type: 'color', default: '#0c0f15',
    help: 'Colour of cells with no outputs (v <= 0). Film: black.' },
  { id: 'color.fog', section: 'Scene colours', label: 'Fog', type: 'color', default: '#1a2034',
    help: 'Fog and volumetric scattering colour.' },
  { id: 'color.heat', section: 'Scene colours', label: 'Heat colour', type: 'color', default: '#ffe9c4',
    help: 'Colour of spend flashes: the glow on cells whose outputs were just spent, and the flash sprites.' },
  { id: 'color.heatGain', section: 'Scene colours', label: 'Heat gain', type: 'number',
    min: 0, max: 20, step: 0.01, default: 2.5,
    help: 'Overall brightness of spend flashes on the terrain; 0 hides them. Above 1 they glow through bloom.' },

  // Colour: grade (post)
  { id: 'color.hueShift', section: 'Grade', label: 'Hue shift', type: 'number',
    min: -180, max: 180, step: 1, default: 0, unit: 'deg', help: 'Rotates every hue by this many degrees.' },
  { id: 'color.saturation', section: 'Grade', label: 'Saturation', type: 'number',
    min: 0, max: 2, step: 0.01, default: 1, help: '0 = greyscale, 1 = unchanged, 2 = double.' },
  { id: 'color.contrast', section: 'Grade', label: 'Contrast', type: 'number',
    min: 0, max: 2, step: 0.01, default: 1, help: 'Contrast around mid grey; 1 = unchanged.' },
  { id: 'color.temperature', section: 'Grade', label: 'Temperature', type: 'number',
    min: -1, max: 1, step: 0.01, default: 0, help: 'White balance: -1 cool (blue) to +1 warm (amber).' },
  { id: 'color.tint', section: 'Grade', label: 'Tint', type: 'number',
    min: -1, max: 1, step: 0.01, default: 0, help: 'White balance: -1 green to +1 magenta.' },
  { id: 'color.lift', section: 'Grade', label: 'Lift', type: 'number',
    min: -0.5, max: 0.5, step: 0.005, default: 0,
    help: 'Shadow offset, tinted by Lift colour: out = (in * gain * gainColour + lift * liftColour * (1 - in)) ^ (1 / gamma).' },
  { id: 'color.liftColor', section: 'Grade', label: 'Lift colour', type: 'color', default: '#ffffff',
    help: 'Tint of the lift (white = neutral).' },
  { id: 'color.gradeGamma', section: 'Grade', label: 'Gamma', type: 'number',
    min: 0.2, max: 5, step: 0.01, scale: 'log', default: 1, help: 'Midtone gamma of the grade; 1 = unchanged.' },
  { id: 'color.gain', section: 'Grade', label: 'Gain', type: 'number',
    min: 0, max: 4, step: 0.01, default: 1, help: 'Highlight multiplier, tinted by Gain colour; 1 = unchanged.' },
  { id: 'color.gainColor', section: 'Grade', label: 'Gain colour', type: 'color', default: '#ffffff',
    help: 'Tint of the gain (white = neutral).' },

  // Colour: tone mapping and exposure (post)
  { id: 'color.toneMapping', section: 'Tone and exposure', label: 'Tone mapping', type: 'enum',
    options: ['none', 'linear', 'reinhard', 'aces', 'agx', 'neutral'],
    optionLabels: { none: 'None', linear: 'Linear', reinhard: 'Reinhard', aces: 'ACES Filmic', agx: 'AgX', neutral: 'Khronos Neutral' },
    default: 'agx', rebuild: 'post', help: 'HDR to display mapping. Film: none.' },
  { id: 'color.exposureMode', section: 'Tone and exposure', label: 'Exposure mode', type: 'enum',
    options: ['manual', 'auto'], optionLabels: { manual: 'Manual', auto: 'Auto (histogram)' },
    webgpuOptions: ['auto'], fallback: 'manual', default: 'manual', rebuild: 'post',
    help: 'Auto measures a luminance histogram with a compute pass (WebGPU only).' },
  { id: 'color.exposure', section: 'Tone and exposure', label: 'Exposure', type: 'number',
    min: 0.01, max: 16, step: 0.01, scale: 'log', default: 1, unit: 'x',
    help: 'Linear exposure multiplier; in auto mode it is the compensation applied on top. Film: 1.' },
  { id: 'color.autoExposureMin', section: 'Tone and exposure', label: 'Auto minimum', type: 'number',
    min: 0.01, max: 16, step: 0.01, scale: 'log', default: 0.25, unit: 'x', webgpu: true,
    help: 'Lowest exposure multiplier auto exposure may choose.' },
  { id: 'color.autoExposureMax', section: 'Tone and exposure', label: 'Auto maximum', type: 'number',
    min: 0.01, max: 16, step: 0.01, scale: 'log', default: 4, unit: 'x', webgpu: true,
    help: 'Highest exposure multiplier auto exposure may choose.' },
  { id: 'color.autoExposureSpeed', section: 'Tone and exposure', label: 'Auto speed', type: 'number',
    min: 0.1, max: 10, step: 0.01, scale: 'log', default: 1.5, unit: '/s', webgpu: true,
    help: 'Adaptation rate per second.' },

  // Colour: LUT and output (post)
  { id: 'color.lut', section: 'LUT and output', label: '3D LUT (.cube)', type: 'file', accept: '.cube',
    default: null, url: false, preset: false, rebuild: 'post',
    help: 'A .cube 3D LUT applied after the grade. Value {name, text}: kept in memory and in JSON exports, never in the URL.' },
  { id: 'color.lutIntensity', section: 'LUT and output', label: 'LUT intensity', type: 'number',
    min: 0, max: 1, step: 0.01, default: 1, help: 'Mix between the graded image (0) and the LUT result (1).' },
  { id: 'color.p3', section: 'LUT and output', label: 'Display P3 output', type: 'bool', default: false,
    rebuild: 'post', help: 'Wide-gamut Display P3 canvas where the browser supports it. Film: off (sRGB).' },

  // Amplification: height
  { id: 'amp.measure', section: 'Height', label: 'Measure', type: 'enum',
    options: ['density', 'count', 'value'], optionLabels: MEASURE_LABELS, default: 'density', rebuild: 'worker',
    help: 'Height value per L0 cell: weighted density = outputs up to 5 BTC + (BTC above 5 BTC outputs) / 5; count = outputs; value = BTC. Coarser levels show the mean per L0 cell.' },
  { id: 'amp.curve', section: 'Height', label: 'Height curve', type: 'enum',
    options: ['log', 'power', 'linear'], optionLabels: { log: 'Logarithmic', power: 'Power', linear: 'Linear (proportional)' },
    default: 'log',
    help: 'log: ln(1 + e v) / ln(1 + e R); power: (v / R) ^ exponent; linear: v / R (e = exposure, R = reference).' },
  { id: 'amp.exponent', section: 'Height', label: 'Power exponent', type: 'number',
    min: 0.05, max: 4, step: 0.01, scale: 'log', default: 0.5, help: 'Exponent of the power curve.' },
  { id: 'amp.exposure', section: 'Height', label: 'Log exposure', type: 'number',
    min: 0.0001, max: 10000, step: 0.0001, scale: 'log', default: 1,
    help: 'Value normalisation e of the log curve; higher lifts small values. The power and linear curves ignore it.' },
  { id: 'amp.reference', section: 'Height', label: 'Reference value', type: 'number',
    min: 0.001, max: 10000000, step: 0.001, scale: 'log', default: 500,
    help: 'Data value that reaches Height at reference, before the minimum height and whale boost. The selected Measure determines whether it counts outputs, BTC or weighted density.' },
  { id: 'amp.exaggeration', section: 'Height', label: 'Height at reference', type: 'number',
    min: 0, max: 200, step: 0.1, default: 10, unit: 'world units',
    help: 'Drawing height at the Reference value, before the minimum height and whale boost. Default 10 height units; this is a height, not a multiplier. The quick control is Height size.' },
  { id: 'amp.floor', section: 'Height', label: 'Floor height', type: 'number',
    min: 0, max: 5, step: 0.005, default: 0.05, unit: 'world units',
    help: 'Minimum height added to every occupied cell so sparse cells stay visible; empty cells stay at 0.' },
  { id: 'amp.whale', section: 'Height', label: 'Whale multiplier', type: 'number',
    min: 0, max: 10, step: 0.01, default: 1, unit: 'x',
    help: 'Height multiplier for rows at or above Colour > Whale threshold. It eases in over the decade of amounts below the threshold (from 1 BTC at the default 10 BTC), so the taller rows rise gradually instead of starting at a cliff.' },

  // Amplification: activity
  { id: 'amp.heatHalfLife', section: 'Activity', label: 'Heat half-life (blocks)', type: 'number',
    min: 0.5, max: 100000, step: 0.5, scale: 'log', default: 30, unit: 'blocks', rebuild: 'worker',
    help: 'A spend flash fades to half every this many blocks (30 blocks = 0.5 s at 1x, about 5 hours of chain time).' },
  { id: 'amp.heatFloor', section: 'Activity', label: 'Flash floor', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.35,
    help: 'Brightness every spend reaches at its block, whatever its amount (as every spent output flashes in the film); 0 makes brightness depend only on the BTC moved.' },
  { id: 'amp.heatReference', section: 'Activity', label: 'Full flash at (BTC)', type: 'number',
    min: 0.001, max: 100000, step: 0.001, scale: 'log', default: 100, unit: 'BTC',
    help: 'BTC moved from one cell (summed with its recent spends) that reaches full flash brightness; smaller spends scale down logarithmically to the floor.' },
  { id: 'amp.heatEdge', section: 'Activity', label: 'Edge flash strength', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.15,
    help: 'Brightness of flashes for coins created within the edge flash window of the current block, ramping to full beyond it. Young coins are spent constantly; the film also keeps those flashes small. 1 treats them like old coins.' },
  { id: 'amp.heatEdgeBlocks', section: 'Activity', label: 'Edge flash window (blocks)', type: 'int',
    min: 1, max: 100000, step: 1, scale: 'log', default: 4032, unit: 'blocks',
    help: 'Coins created within this many blocks of the current block count as creation-edge spends for Edge flash strength (4,032 blocks = about four weeks, close to the film\'s creation-edge flash zone).' },
  { id: 'amp.flashSize', section: 'Activity', label: 'Flash size', type: 'number',
    min: 0, max: 10, step: 0.01, default: 1,
    help: 'Size of the flash sprites over spent cells: at least 3 px on screen, growing to 16 px at the full-flash amount, smaller for coins spent near the creation edge. 0 hides them.' },
  { id: 'amp.flashThreshold', section: 'Activity', label: 'Flash threshold (BTC)', type: 'number',
    min: 0.00000001, max: 100000, step: 0.00000001, scale: 'log', default: 0.0001, unit: 'BTC',
    help: 'Smallest BTC moved from one cell within one block that spawns a flash sprite; the default skips dust. Up to 400 new sprites per frame, old coins and larger amounts first.' },

  // Amplification: markers
  { id: 'amp.edgeGlow', section: 'Markers', label: 'Creation-edge glow', type: 'number',
    min: 0, max: 10, step: 0.01, default: 0.25,
    help: 'Emissive boost on outputs created in the most recent blocks, fading over Edge width; 0 = off. At 1 the newest cells glow at twice their colour and bloom spreads a bright haze around the creation edge.' },
  { id: 'amp.edgeBlocks', section: 'Markers', label: 'Edge width (blocks)', type: 'int',
    min: 1, max: 100000, step: 1, scale: 'log', default: 1008, unit: 'blocks',
    help: 'Width of the creation-edge glow, counted back from the current block (1,008 blocks = about one week).' },
  { id: 'amp.nowPlane', section: 'Markers', label: 'Now plane', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.15,
    help: 'Opacity of the translucent vertical plane at the current block; 0 = off.' },

  // Geometry: surface
  { id: 'geo.smoothing', section: 'Surface', label: 'Smoothing', type: 'enum',
    options: ['none', 'bilinear', 'bicubic'], optionLabels: { none: 'None', bilinear: 'Bilinear', bicubic: 'Bicubic' },
    default: 'bilinear', rebuild: 'material',
    help: 'Height interpolation between cell centres. Changes the surface only when Subdivision is 2 or 4 (at 1x every vertex sits on a cell centre); Stepped cells ignore it.' },
  { id: 'geo.stepped', section: 'Surface', label: 'Stepped cells', type: 'bool', default: false, rebuild: 'material',
    help: 'Flat-topped cells with vertical walls; each cell shows exactly one palette colour. Ignores Smoothing and Subdivision. Applies to the heightfield, which draws the landscape beyond the cylinders of Column cells (and everywhere on WebGL2). About four times the triangles of the smooth surface.' },
  { id: 'geo.steppedWhales', section: 'Surface', label: 'Stepped whale rows', type: 'bool', default: true, rebuild: 'material',
    help: 'Draws the whale rows (amounts at or above the whale threshold, 10 BTC by default) as stepped cells while the rest of the surface stays smooth. Large amounts are sparse, and the smooth surface turns a lone tall cell into a pyramid that narrows to a point, so whale spikes break into dotted hairs from a distance; a stepped cell keeps its width to the top, and far away it is widened to at least 1.5 px. Costs about four times the triangles on those rows.' },
  { id: 'geo.whaleShadows', section: 'Surface', label: 'Whale row shadows', type: 'bool', default: true,
    help: 'The whale rows cast sun shadows, from the smooth surface under their stepped cells: a quarter of the stepped cells\' triangles, and a lone spike throws a shadow that narrows toward its tip. Off, they still receive shadows but the shadow maps skip them; only the shadows whale spikes throw on one another go, and those show mainly from behind the landscape. Balanced and Performance turn it off.' },
  { id: 'geo.subdivision', section: 'Surface', label: 'Subdivision', type: 'enum', options: [1, 2, 4],
    optionLabels: { 1: '1x', 2: '2x', 4: '4x' }, default: 1, rebuild: 'terrain',
    help: 'Heightfield vertices per cell edge (more = smoother bicubic surfaces, more triangles).' },
  { id: 'geo.skirts', section: 'Surface', label: 'Skirts', type: 'bool', default: true, rebuild: 'terrain',
    help: 'Vertical skirts hide cracks between tiles of different levels.' },
  { id: 'geo.groundHorizon', section: 'Surface', label: 'Ground to the horizon', type: 'bool', default: false,
    help: 'Extends the ground under empty cells (Empty cells colour) to the horizon, where the haze blends it into the sky. Off, it ends 20 units past the landscape. The extension shows no data: hovering and picking still stop at the landscape.' },
  { id: 'geo.wireframe', section: 'Surface', label: 'Wireframe', type: 'bool', default: false, rebuild: 'material',
    preset: false, help: 'Draw the terrain as wireframe (diagnostic).' },

  // Geometry: columns (WebGPU compute)
  { id: 'geo.columns', section: 'Columns', label: 'Column cells', type: 'bool', default: true,
    webgpu: true, rebuild: 'terrain',
    help: 'Near the view, every occupied level-0 cell (64 blocks x 1 amount row) is its own column, by default an oval cylinder that fills its cell (Cell shape); the heightfield continues beyond Column radius. Each column has one layer per UTXO; separating lines fade when too small to see. Needs WebGPU compute; WebGL2 draws the heightfield only.' },
  { id: 'geo.columnShape', section: 'Columns', label: 'Cell shape', type: 'enum', options: ['cylinder', 'oval', 'box'],
    optionLabels: { cylinder: 'Round (gaps between rows)', oval: 'Oval (fills the cell)', box: 'Box' },
    default: 'oval', webgpu: true, rebuild: 'material',
    help: 'Shape of each column. Oval: a cylinder stretched to fill its cell, so neighbouring columns touch; far columns fill the whole cell. Round: a round cylinder as wide as the cell (64 blocks) and only 64% of the row deep, so the ground shows between amount rows. Box: a square prism like Stepped cells.' },
  { id: 'geo.cylinderSides', section: 'Columns', label: 'Cylinder sides', type: 'enum', options: [6, 8, 12, 16, 24, 32],
    default: 12, webgpu: true, rebuild: 'material',
    help: 'Sides of each cylinder: rounder outlines up close, at 3 triangles per side per column.' },
  { id: 'geo.columnRadius', section: 'Columns', label: 'Column radius', type: 'int',
    min: 16, max: 8192, step: 1, scale: 'log', default: 4096, unit: 'L0 cells', webgpu: true,
    help: 'Upper limit on how far columns reach from the camera, in level-0 cell widths (64 blocks each). Column detail and the instance budget set the reach first.' },
  { id: 'geo.columnPixels', section: 'Columns', label: 'Column detail', type: 'number',
    min: 1, max: 32, step: 0.1, scale: 'log', default: 4, unit: 'px', webgpu: true,
    help: 'Columns are drawn where a cell is at least this many pixels wide on screen, measured from the camera to the ground, so they follow the camera; smaller cells are drawn by the heightfield. Lower = columns reach farther and cost more (quick setting Column distance).' },
  { id: 'geo.cardPixels', section: 'Columns', label: 'Card detail', type: 'number',
    min: 0, max: 8, step: 0.1, default: 2, unit: 'px', webgpu: true,
    help: 'Beyond the columns, every occupied cell at least this many pixels wide on screen is drawn as a card: one rectangle turned to face the camera, 4 triangles. Without them the smooth heightfield takes over where the columns end and turns lone cells into narrow pyramids, which shows as a line across the landscape. Cards stand only on finest-level tiles already loaded, so they add no tile loads. 0 = off.' },
  { id: 'geo.instanceBudget', section: 'Columns', label: 'Instance budget', type: 'int',
    min: 10000, max: 8000000, step: 1000, scale: 'log', default: 1000000, webgpu: true,
    rebuild: 'terrain', capMax: 'maxInstances',
    help: 'Maximum columns drawn per frame (up to 8,000,000; quick setting Column cap). When the cells within Column distance need more, the column area shrinks to fit. On an Apple M4 Max at 2880x1800, each 100,000 far columns cost about 1.2 to 1.8 ms of GPU time with the Box far style and shadows.' },
  { id: 'geo.columnGap', section: 'Columns', label: 'Column gap', type: 'number',
    min: 0, max: 0.9, step: 0.01, default: 0, webgpu: true,
    help: 'Fraction of each cell footprint left empty around its column. At 0 neighbouring columns touch and the ground shows only where a cell is empty.' },
  { id: 'geo.columnWidth', section: 'Columns', label: 'Column width', type: 'number',
    min: 1, max: 4, step: 0.05, default: 1, unit: 'x', webgpu: true,
    help: 'Widens every column about its cell centre, up to four times the cell, so sparse columns (an exchange\'s outputs with Hide the rest) stay visible from farther away. Above 1 neighbouring columns overlap; hovering and the inspector still use the cell.' },
  { id: 'geo.farColumns', section: 'Columns', label: 'Far columns', type: 'enum', options: ['prism', 'card', 'flat', 'cross'],
    optionLabels: { prism: 'Box', card: 'Card', flat: 'Flat card', cross: 'Cross' },
    default: 'prism', webgpu: true, rebuild: 'material',
    help: 'How columns narrower than 20 px on screen are drawn (most columns, far from the camera). Box: a 4-sided box shaded round, 12 triangles. Card: one rectangle that turns to face the camera, as wide as the column seen from there, with a flat top, 4 triangles. Flat card: the rectangle alone, 2 triangles; seen from straight above it thins to nothing. Cross: two crossed rectangles that stay put, 4 triangles. The rectangles are shaded as if round.' },
  { id: 'geo.farShadows', section: 'Columns', label: 'Far column shadows', type: 'bool', default: true,
    help: 'Far columns (narrower than 20 px on screen) cast sun shadows. Off saves most of the shadow cost of the columns; the near columns and the landscape beyond the columns keep their shadows.' },

  // Geometry: level of detail
  { id: 'geo.lodBias', section: 'Level of detail', label: 'LOD bias', type: 'number',
    min: -3, max: 3, step: 0.1, default: 0,
    help: '+1 asks for one level finer detail, -1 one level coarser (refinement threshold = pixels per cell x 2^-bias).' },
  { id: 'geo.pixelsPerCell', section: 'Level of detail', label: 'Pixels per cell', type: 'number',
    min: 0.5, max: 32, step: 0.1, scale: 'log', default: 3, unit: 'px',
    help: 'Refine a tile while its cells cover more than this many screen pixels; lower = finer, more tiles.' },
  { id: 'geo.tileBudget', section: 'Level of detail', label: 'Tile budget', type: 'int',
    min: 32, max: 400, step: 1, default: 225, rebuild: 'terrain', capMax: 'maxTileBudget',
    help: 'Maximum resident tiles in the worker and the GPU atlas (each costs about 1.25 MiB of GPU memory on WebGPU (1 MiB on WebGL2) and 2 MiB in the worker).' },
  { id: 'geo.uniform', section: 'Level of detail', label: 'Same at every distance', type: 'bool', default: false,
    rebuild: 'terrain',
    help: 'Draws the whole landscape one way, so nothing changes as the camera moves: no columns near the camera, no stepped whale rows, one subdivision, and every tile at Uniform level. With Cell shape Columns or Boxes every cell is a flat-topped step; with Smooth the surface is smooth everywhere. Far cells can be narrower than a pixel and shimmer, and more tiles must load: if the tile budget is too small, the farthest tiles stay coarser.' },
  { id: 'geo.uniformLevel', section: 'Level of detail', label: 'Uniform level', type: 'int',
    min: 0, max: 4, step: 1, default: 1,
    help: 'Detail level of every tile with Same at every distance on. 0: a cell per 64 blocks and amount row, the finest; the whole landscape takes 758 tiles, more than the tile budget allows, so it fits only a partial view. 1: 128 blocks by 2 rows; the whole landscape takes 218 tiles and fits High. 2: 256 by 4 (68 tiles). 3: 512 by 8. 4: 1,024 by 16.' },

  // Lighting: sun
  { id: 'light.sunAzimuth', section: 'Sun', label: 'Sun azimuth', type: 'number',
    min: 0, max: 360, step: 1, default: 98, unit: 'deg',
    help: 'Direction the sunlight comes from, clockwise seen from above: 0 = from -z (large-amount rows), 90 = from +x (tip), 180 = from +z (default camera side), 270 = from -x (genesis).' },
  { id: 'light.sunElevation', section: 'Sun', label: 'Sun elevation', type: 'number',
    min: -5, max: 90, step: 0.5, default: -1.5, unit: 'deg', help: 'Height of the sun above the horizon; below 0 only its afterglow lights the walls that face it.' },
  { id: 'light.sunIntensity', section: 'Sun', label: 'Sun intensity', type: 'number',
    min: 0, max: 20, step: 0.01, default: 5, help: 'Directional light intensity. Film: 0.' },
  { id: 'light.sunColor', section: 'Sun', label: 'Sun colour', type: 'color', default: '#ffa58c',
    help: 'Colour of the directional light.' },

  // Lighting: ambient
  { id: 'light.skyColor', section: 'Ambient', label: 'Sky light', type: 'color', default: '#9aaef0',
    help: 'Hemisphere light colour from above.' },
  { id: 'light.groundColor', section: 'Ambient', label: 'Ground light', type: 'color', default: '#2a2430',
    help: 'Hemisphere light colour from below.' },
  { id: 'light.ambient', section: 'Ambient', label: 'Ambient intensity', type: 'number',
    min: 0, max: 5, step: 0.01, default: 1.6, help: 'Hemisphere (sky and ground) light intensity. Film: 0.' },
  { id: 'light.rim', section: 'Ambient', label: 'Rim light', type: 'number',
    min: 0, max: 5, step: 0.01, default: 0.35, help: 'Fresnel rim light that outlines peaks against the background. Film: 0.' },
  { id: 'light.rimColor', section: 'Ambient', label: 'Rim colour', type: 'color', default: '#8fb8ff',
    help: 'Colour of the rim light.' },

  // Lighting: material
  { id: 'light.emissive', section: 'Material', label: 'Emissive strength', type: 'number',
    min: 0, max: 10, step: 0.01, default: 0.4,
    help: 'Self-illumination by the palette colour. Emissive 1 with albedo 0 shows the unlit palette colour (Film).' },
  { id: 'light.albedo', section: 'Material', label: 'Albedo', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.85, help: 'Diffuse reflectance as a fraction of the palette colour. Film: 0.' },
  { id: 'light.roughness', section: 'Material', label: 'Roughness', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.65, help: 'Surface roughness of the terrain material.' },
  { id: 'light.metalness', section: 'Material', label: 'Metalness', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.05, help: 'Metalness of the terrain material.' },
  { id: 'light.floorReflection', section: 'Material', label: 'Floor reflection', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0,
    help: 'Makes the ground (empty cells) a mirror through screen-space reflections (Effects > SSR); without SSR it only turns the ground dark and glossy. 0 = off.' },

  // Lighting: shadows
  { id: 'light.shadows', section: 'Shadows', label: 'Shadows', type: 'bool', default: true, rebuild: 'shadows',
    help: 'Sun shadows through cascaded shadow maps. Film: off.' },
  { id: 'light.cascades', section: 'Shadows', label: 'Cascades', type: 'int',
    min: 1, max: 4, step: 1, default: 3, rebuild: 'shadows', help: 'Cascaded shadow map splits.' },
  { id: 'light.shadowMapSize', section: 'Shadows', label: 'Shadow map size', type: 'enum', options: [1024, 2048, 4096],
    default: 2048, rebuild: 'shadows', unit: 'px', help: 'Resolution of each cascade.' },
  { id: 'light.shadowFilter', section: 'Shadows', label: 'Shadow filter', type: 'enum',
    options: ['basic', 'pcf', 'vsm', 'pcss'],
    optionLabels: { basic: 'Hard', pcf: 'PCF', vsm: 'VSM', pcss: 'PCSS (contact-hardening)' },
    default: 'pcf', rebuild: 'shadows',
    help: 'Shadow filtering. PCSS softens shadows with distance from the occluder (custom filter node; measured about +10 ms per frame at 4K on the M4 Max).' },
  { id: 'light.shadowSoftness', section: 'Shadows', label: 'Softness', type: 'number',
    min: 0, max: 10, step: 0.05, default: 1, help: 'Filter radius (shadow.radius); light size for PCSS.' },
  { id: 'light.shadowBias', section: 'Shadows', label: 'Bias', type: 'number',
    min: -0.01, max: 0.01, step: 0.00005, default: -0.0005, help: 'Depth bias against shadow acne.' },

  // Lighting: atmosphere
  { id: 'light.fogDensity', section: 'Atmosphere', label: 'Fog density', type: 'number',
    min: 0, max: 0.05, step: 0.00001, scale: 'log', logMin: 0.00005, default: 0.002,
    help: 'Fog density per world unit; 0 = no fog. Film: 0.' },
  { id: 'light.fogHeightFalloff', section: 'Atmosphere', label: 'Fog height falloff', type: 'number',
    min: 0, max: 1, step: 0.001, scale: 'log', logMin: 0.001, default: 0.05,
    help: 'Fog thins with height: density * exp(-falloff * y). 0 = uniform fog.' },
  { id: 'light.volumetric', section: 'Atmosphere', label: 'Volumetric light', type: 'bool', default: false,
    rebuild: 'post',
    help: 'Ray-marched height-fog volume lit by the sun with its own shadow map, so peaks cast shafts through the haze; rendered at half resolution and smoothed. Density follows Fog density and Fog height falloff.' },
  { id: 'light.volumetricSteps', section: 'Atmosphere', label: 'Volumetric steps', type: 'int',
    min: 8, max: 256, step: 1, scale: 'log', default: 32, help: 'Ray-march steps of the half-resolution volumetric pass.' },
  { id: 'light.volumetricIntensity', section: 'Atmosphere', label: 'Volumetric intensity', type: 'number',
    min: 0, max: 4, step: 0.01, default: 1, help: 'Scales the scattered light.' },
  { id: 'light.godRays', section: 'Atmosphere', label: 'God rays', type: 'bool', default: false, rebuild: 'post',
    help: 'Screen-space light shafts: a half-resolution radial blur of the sky around the sun position on screen, visible when the sun is near or in view. Needs no shadows; shadowed shafts through the haze come from Volumetric light.' },
  { id: 'light.godRaysIntensity', section: 'Atmosphere', label: 'God ray intensity', type: 'number',
    min: 0, max: 4, step: 0.01, default: 1, help: 'Strength of the light shafts.' },

  // Lighting: sky
  { id: 'light.sky', section: 'Sky', label: 'Sky', type: 'bool', default: true,
    help: 'Sky gradient dome, which covers the background colour. Film: off.' },
  { id: 'light.stars', section: 'Sky', label: 'Stars', type: 'bool', default: true, help: 'Star field. Film: off.' },
  { id: 'light.starDensity', section: 'Sky', label: 'Star density', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.5, help: 'Fraction of the star field shown.' },

  // Effects: ambient occlusion
  { id: 'fx.ao', section: 'Ambient occlusion', label: 'Ambient occlusion', type: 'enum',
    options: ['off', 'ssao', 'gtao'], optionLabels: { off: 'Off', ssao: 'SSAO', gtao: 'GTAO' },
    default: 'ssao', rebuild: 'post',
    help: 'Screen-space ambient occlusion. SSAO is blurred and steady. GTAO is more detailed but noisier: TRAA averages its noise, and without TRAA a light blur leaves dark blotches between the spikes. Film: off.' },
  { id: 'fx.aoRadius', section: 'Ambient occlusion', label: 'AO radius', type: 'number',
    min: 0.05, max: 10, step: 0.01, scale: 'log', default: 1, unit: 'world units', help: 'Occlusion sampling radius.' },
  { id: 'fx.aoIntensity', section: 'Ambient occlusion', label: 'AO intensity', type: 'number',
    min: 0, max: 4, step: 0.01, default: 1, help: 'Darkening strength.' },
  { id: 'fx.aoSamples', section: 'Ambient occlusion', label: 'AO samples', type: 'int',
    min: 4, max: 64, step: 1, default: 16, rebuild: 'post', help: 'Samples per pixel.' },

  // Effects: global illumination (WebGPU)
  { id: 'fx.ssgi', section: 'Global illumination', label: 'SSGI', type: 'bool', default: false,
    webgpu: true, rebuild: 'post', help: 'Screen-space global illumination: indirect light and colour bleeding between peaks. Off while Depth of field is on: the two together froze the page.' },
  { id: 'fx.ssgiSamples', section: 'Global illumination', label: 'SSGI steps', type: 'int',
    min: 4, max: 32, step: 1, default: 8, webgpu: true,
    help: 'SSGINode stepCount; slices = ceil(steps / 8); samples per pixel = slices * steps * 2.' },
  { id: 'fx.ssgiIntensity', section: 'Global illumination', label: 'SSGI intensity', type: 'number',
    min: 0, max: 4, step: 0.01, default: 1, webgpu: true, help: 'Strength of the indirect light.' },

  // Effects: reflections
  { id: 'fx.ssr', section: 'Reflections', label: 'SSR', type: 'bool', default: false, rebuild: 'post',
    help: 'Screen-space reflections.' },
  { id: 'fx.ssrIntensity', section: 'Reflections', label: 'SSR intensity', type: 'number',
    min: 0, max: 2, step: 0.01, default: 1, help: 'Reflection strength.' },
  { id: 'fx.ssrSteps', section: 'Reflections', label: 'SSR steps', type: 'int',
    min: 8, max: 64, step: 1, default: 32, help: 'Ray-march steps (SSRNode quality = steps / 64).' },

  // Effects: bloom
  { id: 'fx.bloom', section: 'Bloom', label: 'Bloom', type: 'bool', default: true, rebuild: 'post',
    help: 'Glow around bright pixels. Film: off.' },
  { id: 'fx.bloomThreshold', section: 'Bloom', label: 'Threshold', type: 'number',
    min: 0, max: 4, step: 0.01, default: 0.85, help: 'Luminance above which pixels bloom.' },
  { id: 'fx.bloomStrength', section: 'Bloom', label: 'Strength', type: 'number',
    min: 0, max: 3, step: 0.01, default: 0.6, help: 'Bloom intensity.' },
  { id: 'fx.bloomRadius', section: 'Bloom', label: 'Radius', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0.4, help: 'Bloom spread (0..1).' },
  { id: 'fx.bloomMips', section: 'Bloom', label: 'Mip levels', type: 'int',
    min: 1, max: 5, step: 1, default: 5, rebuild: 'post',
    help: 'Narrows the glow by dropping the widest mips. It does not reduce GPU cost: the stock BloomNode always runs 5 passes.' },

  // Effects: depth of field
  { id: 'fx.dof', section: 'Depth of field', label: 'Depth of field', type: 'bool', default: false, rebuild: 'post',
    help: 'Blur outside the focal plane. Turns SSGI off while it is on (the two together froze the page).' },
  { id: 'fx.dofAutoFocus', section: 'Depth of field', label: 'Auto focus', type: 'bool', default: true,
    help: 'Focus on the terrain at screen centre (the crosshair).' },
  { id: 'fx.dofFocus', section: 'Depth of field', label: 'Focus distance', type: 'number',
    min: 0.5, max: 2000, step: 0.1, scale: 'log', default: 100, unit: 'world units',
    help: 'Focus distance when auto focus is off.' },
  { id: 'fx.dofAperture', section: 'Depth of field', label: 'Aperture', type: 'number',
    min: 0.1, max: 10, step: 0.01, scale: 'log', default: 1, help: 'Bigger = shallower focus.' },
  { id: 'fx.dofMaxBlur', section: 'Depth of field', label: 'Max blur', type: 'number',
    min: 0, max: 20, step: 0.01, default: 4, help: 'Largest bokeh size.' },

  // Effects: motion blur
  { id: 'fx.motionBlur', section: 'Motion blur', label: 'Motion blur', type: 'bool', default: false, rebuild: 'post',
    help: 'Velocity-based blur while the camera or terrain moves.' },
  { id: 'fx.motionBlurAmount', section: 'Motion blur', label: 'Amount', type: 'number',
    min: 0, max: 2, step: 0.01, default: 0.5, help: 'Velocity scale; 1 = one frame of motion.' },

  // Effects: lens
  { id: 'fx.grain', section: 'Lens', label: 'Film grain', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0, help: 'Grain intensity; 0 = off.' },
  { id: 'fx.chromatic', section: 'Lens', label: 'Chromatic aberration', type: 'number',
    min: 0, max: 2, step: 0.01, default: 0, help: 'Colour fringing towards the edges; 0 = off.' },
  { id: 'fx.vignette', section: 'Lens', label: 'Vignette', type: 'number',
    min: 0, max: 1, step: 0.01, default: 0, help: 'Darkening towards the corners; 0 = off.' },

  // Camera (personal preferences; presets never change them)
  { id: 'camera.fov', label: 'Field of view', type: 'number', min: 15, max: 110, step: 1, default: 50,
    unit: 'deg', preset: false, help: 'Vertical field of view.' },
  { id: 'camera.flySpeed', label: 'Flight speed', type: 'number', min: 0.05, max: 50, step: 0.01, scale: 'log',
    default: 1, unit: 'x', url: false, preset: false,
    help: 'Flight speed multiplier; speed also scales with height above the terrain and the wheel changes it in flight.' },
  { id: 'camera.sensitivity', label: 'Mouse sensitivity', type: 'number', min: 0.1, max: 5, step: 0.01, scale: 'log',
    default: 1, unit: 'x', url: false, preset: false, help: 'Mouse look and orbit sensitivity.' },
  { id: 'camera.invertY', label: 'Invert Y', type: 'bool', default: false, url: false, preset: false,
    help: 'Invert vertical mouse look in flight mode. In plane mode, pushing up (mouse or stick up, the up arrow) raises the nose; this switches to pulling back, as in flight sims.' },
  { id: 'camera.damping', label: 'Damping', type: 'number', min: 0, max: 0.95, step: 0.01, default: 0.2,
    url: false, preset: false, help: 'Smoothing of camera motion: 0 = immediate, higher = smoother.' },
  { id: 'camera.collision', label: 'Terrain collision', type: 'bool', default: true, url: false, preset: false,
    help: 'Keep the camera above the terrain surface.' },

  // Display: resolution
  { id: 'display.scale', section: 'Resolution', label: 'Resolution scale', type: 'number',
    min: 0.25, max: 2, step: 0.05, default: 1, unit: 'x',
    help: 'Render resolution as a multiple of devicePixelRatio (2 = 7680x4320 on a 3840x2160 canvas).' },
  { id: 'display.autoScale', section: 'Resolution', label: 'Auto scale', type: 'bool', default: false, preset: false,
    help: 'Adjust the scale between minimum and maximum to hold the target frame rate. A personal preference that looks and links leave alone; choosing a quality in the panel turns it off, so the tier renders at its own resolution.' },
  { id: 'display.targetFps', section: 'Resolution', label: 'Target fps', type: 'int',
    min: 24, max: 240, step: 1, default: 60, unit: 'fps', preset: false, help: 'Frame rate auto scale aims for.' },
  { id: 'display.scaleMin', section: 'Resolution', label: 'Auto minimum', type: 'number',
    min: 0.25, max: 2, step: 0.05, default: 0.5, unit: 'x', preset: false, help: 'Lowest scale auto scale may choose.' },
  { id: 'display.scaleMax', section: 'Resolution', label: 'Auto maximum', type: 'number',
    min: 0.25, max: 2, step: 0.05, default: 2, unit: 'x', preset: false, help: 'Highest scale auto scale may choose.' },

  // Display: anti-aliasing
  { id: 'display.aa', section: 'Anti-aliasing', label: 'Anti-aliasing', type: 'enum',
    options: ['none', 'fxaa', 'smaa', 'traa'],
    optionLabels: { none: 'None', fxaa: 'FXAA', smaa: 'SMAA', traa: 'TRAA (temporal)' },
    default: 'smaa', rebuild: 'post',
    help: 'Post-process anti-aliasing. TRAA blends jittered frames: smoother edges in motion, but it softens the thin spikes and makes them shimmer even with the camera still. Film: none.' },
  { id: 'display.ssaa', section: 'Anti-aliasing', label: 'Supersampling', type: 'enum', options: [1, 2, 4],
    optionLabels: { 1: 'Off', 2: '2x', 4: '4x' }, default: 1, rebuild: 'post',
    help: 'Supersamples the scene pass only, at sqrt(N) times the resolution per axis (4 = 2x2), resolved by an exact box downsample. Effects run at output resolution; TRAA is skipped while supersampling is on.' },

  // Display: overlays (personal preferences, except Grid, which BitcoinTimelapse.com turns off)
  { id: 'display.overlay', section: 'Overlays', label: 'Performance overlay', type: 'bool', default: false,
    url: false, preset: false, help: 'fps, CPU and GPU ms per pass, triangles, instances, tiles and worker rate.' },
  { id: 'display.labels', section: 'Overlays', label: 'Axis labels', type: 'bool', default: true, preset: false,
    help: 'Block and date labels along the near edge with the replay block marked, and an amount scale beside the tip that moves with it (and at genesis when in view). Labels under a panel are hidden.' },
  { id: 'display.grid', section: 'Overlays', label: 'Grid', type: 'bool', default: true,
    help: 'Reference grid lines on the ground. Film: off, because grid lines draw over palette colours.' },
  { id: 'display.legend', section: 'Overlays', label: 'Legend', type: 'bool', default: true, url: false, preset: false,
    help: 'Colour and height legend.' },
  { id: 'display.minimap', section: 'Overlays', label: 'Minimap', type: 'bool', default: true, url: false, preset: false,
    help: 'Overview map with the camera footprint.' },
  { id: 'display.hud', section: 'Overlays', label: 'HUD', type: 'bool', default: true, url: false, preset: false,
    help: 'Block, date and playback readout.' },

  // Owners: the owner layer (Owners button), which lights the outputs paying known addresses
  // of the chosen exchanges.
  // From 0.1: darker, the rest is black shapes that only hide the lit outputs behind them.
  { id: 'owners.dim', label: 'Dim the rest', type: 'number', min: 0.1, max: 1, step: 0.01, default: 0.2, preset: false,
    help: 'While owners are lit, brightness of every cell and column layer no lit owner holds: 0.1 is the darkest, 1 leaves them unchanged; Hide the rest removes them. Only the lit owners\u2019 spends flash.' },
  { id: 'owners.only', label: 'Hide the rest', type: 'bool', default: false, preset: false,
    help: 'While owners are lit, show their outputs alone: every other output disappears, and heights, columns and flashes count only the lit owners.' },
  { id: 'owners.flat', label: 'Flatten the rest', type: 'bool', default: true, preset: false,
    help: 'While owners are lit, heights and columns count only their outputs: every other cell keeps its colour and lies flat, dimmed by Dim the rest, so nothing stands in front of the lit outputs. Off, the rest keeps its height. Has no effect while Hide the rest is on.' },

  // Transactions (ui/tx.js).
  { id: 'tx.trail', label: 'Transaction trail', type: 'number', min: 0, max: 100000, step: 1, default: 5000, preset: false,
    help: 'How many earlier transactions stay drawn as a dim trail while you hop or follow a coin; 0 keeps none.' },
  { id: 'tx.shape', label: 'Transaction shape', type: 'enum', options: ['auto', 'arch', 'hop'],
    optionLabels: { auto: 'Automatic', arch: 'Arch', hop: 'Hop' }, default: 'auto', preset: false,
    help: 'Automatic: when most of a transaction\u2019s value stays where it was (within 1,000 blocks and 10 amount rows), the coins there are joined by a small hop among the columns and every coin elsewhere gets its own arc to or from it; a transaction whose value travels is one arch standing above the columns. Arch: the arch for every transaction, which loops back on itself when the value stays in one place. Hop: every coin is treated as staying.' },
  { id: 'tx.dust', label: 'Hide dust up to (sat)', type: 'number', min: 0, max: 100000000, step: 1, default: 1000, preset: false,
    help: 'Coins of at most this many sat get no ribbon in a transaction: spam and dust, insignificant amounts that clutter it. 0 draws every coin. The card still lists them, and a transaction with no larger coin is drawn whole.' },
  { id: 'tx.ribbons', label: 'Ribbons a side', type: 'number', min: 2, max: 20000, step: 1, default: 1000, preset: false,
    help: 'The most ribbons an open transaction draws for its inputs, and for its outputs. Past it the largest half keep their own cell and the rest merge by coarser cells; every coin stays listed in the card.' },
];

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function finalize(raw) {
  const group = raw.id.slice(0, raw.id.indexOf('.'));
  const entry = {
    group,
    section: null,
    scale: 'linear',
    webgpu: false,
    rebuild: 'none',
    url: true,
    preset: true,
    help: '',
    ...raw,
  };
  if (entry.group !== group) throw new Error('settings schema: group/id mismatch for ' + raw.id);
  if (NEEDS[raw.id]) entry.needs = NEEDS[raw.id];
  return deepFreeze(entry);
}

// Conditions under which a setting changes the image (the 'needs' field; the panel dims a
// setting whose conditions fail and says why). Read from the renderer and checked by the
// settings audit (landscape/tests/shell-browser-checks.mjs --audit): the floor and terrain
// colours are multiplied by albedo, so with albedo 0 ambient light shows nowhere, but the sun
// still makes specular highlights; the flash sprites read the heat reference, edge strength and
// edge window even when the terrain's heat glow is off; SSGI uses the AO radius as its own
// radius; the shadow filter sets the renderer's shadow-map type, which the volumetric light's
// shadow map uses too.
const gt0 = (id) => ({ id, gt: 0 });
const on = (id) => ({ id, is: true });
const off = (id) => ({ id, is: false });
const ADAPTIVE = off('geo.uniform');
const LIT = gt0('light.albedo');
const HEAT_OR_FLASH = { any: [gt0('color.heatGain'), gt0('amp.flashSize')] };
const SUN_SEEN = { any: [gt0('light.sunIntensity'), on('light.sky'), on('light.volumetric'), on('light.godRays')] };
const AO_ON = { id: 'fx.ao', ne: 'off' };
export const NEEDS = deepFreeze({
  'color.gradient': [{ id: 'color.palette', is: 'custom' }],
  'color.whiteHotBTC': [{ any: [on('color.whiteHot'), { id: 'amp.whale', ne: 1 }, on('geo.steppedWhales')] }],
  'color.background': [{ id: 'light.sky', is: false }],
  'color.fog': [{ any: [gt0('light.fogDensity'), on('light.sky')] }],
  'color.heat': [HEAT_OR_FLASH],
  'color.liftColor': [{ id: 'color.lift', ne: 0 }],
  'color.autoExposureMin': [{ id: 'color.exposureMode', is: 'auto' }],
  'color.autoExposureMax': [{ id: 'color.exposureMode', is: 'auto' }],
  'color.autoExposureSpeed': [{ id: 'color.exposureMode', is: 'auto' }],
  'color.lutIntensity': [{ id: 'color.lut', notNull: true }],
  'amp.exponent': [{ id: 'amp.curve', is: 'power' }],
  'amp.exposure': [{ id: 'amp.curve', is: 'log' }],
  'amp.heatHalfLife': [HEAT_OR_FLASH],
  'amp.heatFloor': [gt0('color.heatGain')],
  'amp.heatReference': [HEAT_OR_FLASH],
  'amp.heatEdge': [HEAT_OR_FLASH],
  'amp.heatEdgeBlocks': [HEAT_OR_FLASH],
  'amp.flashThreshold': [gt0('amp.flashSize')],
  'amp.edgeBlocks': [gt0('amp.edgeGlow')],
  'geo.smoothing': [{ id: 'geo.stepped', is: false }, { id: 'geo.subdivision', ne: 1 }],
  'geo.subdivision': [{ id: 'geo.stepped', is: false }],
  'geo.steppedWhales': [{ id: 'geo.stepped', is: false }, ADAPTIVE],
  'geo.whaleShadows': [on('geo.steppedWhales'), { id: 'geo.stepped', is: false }, on('light.shadows'), ADAPTIVE],
  'geo.columnShape': [on('geo.columns'), ADAPTIVE],
  'geo.cylinderSides': [on('geo.columns'), { id: 'geo.columnShape', ne: 'box' }, ADAPTIVE],
  'geo.columnRadius': [on('geo.columns'), ADAPTIVE],
  'geo.columnPixels': [on('geo.columns'), ADAPTIVE],
  'geo.cardPixels': [on('geo.columns'), ADAPTIVE],
  'geo.instanceBudget': [on('geo.columns'), ADAPTIVE],
  'geo.columnGap': [on('geo.columns'), ADAPTIVE],
  'geo.columnWidth': [on('geo.columns'), ADAPTIVE],
  'geo.farColumns': [on('geo.columns'), ADAPTIVE],
  'geo.farShadows': [on('geo.columns'), on('light.shadows'), ADAPTIVE],
  'geo.lodBias': [ADAPTIVE],
  'geo.pixelsPerCell': [ADAPTIVE],
  'geo.uniformLevel': [on('geo.uniform')],
  'light.sunAzimuth': [SUN_SEEN],
  'light.sunElevation': [SUN_SEEN],
  'light.sunColor': [SUN_SEEN],
  'light.skyColor': [{ any: [on('light.sky'), gt0('light.ambient')] }],
  'light.groundColor': [{ any: [on('light.sky'), gt0('light.ambient')] }],
  'light.ambient': [LIT],
  'light.rimColor': [gt0('light.rim')],
  'light.shadows': [gt0('light.sunIntensity')],
  'light.cascades': [on('light.shadows')],
  'light.shadowMapSize': [on('light.shadows')],
  'light.shadowFilter': [{ any: [on('light.shadows'), on('light.volumetric')] }],
  'light.shadowSoftness': [on('light.shadows')],
  'light.shadowBias': [on('light.shadows')],
  'light.fogHeightFalloff': [gt0('light.fogDensity')],
  'light.volumetric': [gt0('light.sunIntensity')],
  'light.volumetricSteps': [on('light.volumetric')],
  'light.volumetricIntensity': [on('light.volumetric')],
  'light.godRays': [gt0('light.sunIntensity')],
  'light.godRaysIntensity': [on('light.godRays')],
  'light.starDensity': [on('light.stars')],
  'fx.aoRadius': [{ any: [AO_ON, on('fx.ssgi')] }],
  'fx.aoIntensity': [AO_ON],
  'fx.aoSamples': [AO_ON, { id: 'fx.ssgi', is: false }],
  'fx.ssgi': [{ id: 'fx.dof', is: false }],
  'fx.ssgiSamples': [on('fx.ssgi')],
  'fx.ssgiIntensity': [on('fx.ssgi')],
  'fx.ssrIntensity': [on('fx.ssr')],
  'fx.ssrSteps': [on('fx.ssr')],
  'fx.bloomThreshold': [on('fx.bloom')],
  'fx.bloomStrength': [on('fx.bloom')],
  'fx.bloomRadius': [on('fx.bloom')],
  'fx.bloomMips': [on('fx.bloom')],
  'fx.dofAutoFocus': [on('fx.dof')],
  'fx.dofFocus': [on('fx.dof'), { id: 'fx.dofAutoFocus', is: false }],
  'fx.dofAperture': [on('fx.dof')],
  'fx.dofMaxBlur': [on('fx.dof')],
  'fx.motionBlurAmount': [on('fx.motionBlur')],
  'display.targetFps': [on('display.autoScale')],
  'display.scaleMin': [on('display.autoScale')],
  'display.scaleMax': [on('display.autoScale')],
});

export const SCHEMA = Object.freeze(ENTRIES.map(finalize));

export const SCHEMA_BY_ID = new Map(SCHEMA.map((entry) => [entry.id, entry]));

// Every condition names a real setting (checked once at load).
(function checkNeeds() {
  const visit = (cond, owner) => {
    if (cond.any) { for (const c of cond.any) visit(c, owner); return; }
    if (!SCHEMA_BY_ID.has(cond.id)) throw new Error('settings schema: ' + owner + ' needs unknown setting ' + cond.id);
  };
  for (const [id, list] of Object.entries(NEEDS)) {
    if (!SCHEMA_BY_ID.has(id)) throw new Error('settings schema: needs for unknown setting ' + id);
    for (const cond of list) visit(cond, id);
  }
})();

// Value bundles shared by the looks below and the quick settings (settings.quick.js). A look
// built from them reads as one definite option in every quick control. The times of day lie
// on one sun path, which the quick setting Time of day runs as a clock: sunrise at 6:30
// (azimuth 290), morning at 9:30 (241, 38 degrees up, a clear blue sky and pale haze), noon
// (200, 62 degrees up), sunset at 17:30 (110), about 16 degrees an hour.
// Dusk, the schema defaults (the Landscape look), is the blue hour at 18:15: the sun just below
// the horizon on the same path, its afterglow on the walls that face it, stars coming out.
// Night is moonlight from the other side, so the palette's own glow lights the landscape.
export const TIME_OF_DAY = deepFreeze({
  sunrise: { 'light.sunAzimuth': 290, 'light.sunElevation': 9, 'light.sunIntensity': 4.5, 'light.sunColor': '#ffc78a',
    'light.skyColor': '#f6d6b8', 'light.groundColor': '#3a2e28', 'light.ambient': 0.5, 'light.stars': false, 'color.fog': '#5a3f3a' },
  morning: { 'light.sunAzimuth': 241, 'light.sunElevation': 38, 'light.sunIntensity': 4.3, 'light.sunColor': '#fff1dc',
    'light.skyColor': '#6f9fe8', 'light.groundColor': '#5b5a52', 'light.ambient': 0.9, 'light.stars': false, 'color.fog': '#c8d6e8' },
  day: { 'light.sunAzimuth': 200, 'light.sunElevation': 62, 'light.sunIntensity': 4, 'light.sunColor': '#ffffff',
    'light.skyColor': '#7eabef', 'light.groundColor': '#6b6e72', 'light.ambient': 1.1, 'light.stars': false, 'color.fog': '#bed3ee' },
  sunset: { 'light.sunAzimuth': 110, 'light.sunElevation': 6, 'light.sunIntensity': 6, 'light.sunColor': '#ff9a4a',
    'light.skyColor': '#ffb27a', 'light.groundColor': '#3a2a2e', 'light.ambient': 0.35, 'light.stars': false, 'color.fog': '#4a2a2a' },
  dusk: { 'light.sunAzimuth': 98, 'light.sunElevation': -1.5, 'light.sunIntensity': 5, 'light.sunColor': '#ffa58c',
    'light.skyColor': '#9aaef0', 'light.groundColor': '#2a2430', 'light.ambient': 1.6, 'light.stars': true, 'color.fog': '#1a2034' },
  night: { 'light.sunAzimuth': 225, 'light.sunElevation': -3, 'light.sunIntensity': 0.8, 'light.sunColor': '#a8bcff',
    'light.skyColor': '#1b2747', 'light.groundColor': '#08090d', 'light.ambient': 0.5, 'light.stars': true, 'color.fog': '#05070d' },
});
export const SKY = deepFreeze({ on: { 'light.sky': true }, off: { 'light.sky': false, 'light.stars': false } });
export const HAZE = deepFreeze({
  none: { 'light.fogDensity': 0 },
  light: { 'light.fogDensity': 0.002, 'light.fogHeightFalloff': 0.05 },
  mist: { 'light.fogDensity': 0.004, 'light.fogHeightFalloff': 0.05 },
  thick: { 'light.fogDensity': 0.008, 'light.fogHeightFalloff': 0.02 },
});
export const SHADOWS = deepFreeze({ on: { 'light.shadows': true }, off: { 'light.shadows': false } });
export const GLOW = deepFreeze({
  off: { 'fx.bloom': false },
  soft: { 'fx.bloom': true, 'fx.bloomStrength': 0.35, 'fx.bloomThreshold': 0.95, 'fx.bloomRadius': 0.3 },
  normal: { 'fx.bloom': true, 'fx.bloomStrength': 0.6, 'fx.bloomThreshold': 0.85, 'fx.bloomRadius': 0.4 },
  strong: { 'fx.bloom': true, 'fx.bloomStrength': 1.2, 'fx.bloomThreshold': 0.55, 'fx.bloomRadius': 0.6 },
});
export const BIG_COINS = deepFreeze({ normal: { 'amp.whale': 1 }, taller: { 'amp.whale': 2 }, towering: { 'amp.whale': 4 } });
// Boxes also step the heightfield beyond the columns, so the far landscape matches them.
export const CELL_SHAPES = deepFreeze({
  smooth: { 'geo.columns': false, 'geo.stepped': false },
  columns: { 'geo.columns': true, 'geo.columnShape': 'oval', 'geo.stepped': false },
  boxes: { 'geo.columns': true, 'geo.columnShape': 'box', 'geo.stepped': true },
  stepped: { 'geo.columns': false, 'geo.stepped': true },
});
export const FLASHES = deepFreeze({
  off: { 'color.heatGain': 0, 'amp.flashSize': 0 },
  subtle: { 'color.heatGain': 1, 'amp.flashSize': 0.5 },
  normal: { 'color.heatGain': 2.5, 'amp.flashSize': 1 },
  strong: { 'color.heatGain': 6, 'amp.flashSize': 2 },
});
export const FLASH_TRAIL = deepFreeze({
  short: { 'amp.heatHalfLife': 10 }, normal: { 'amp.heatHalfLife': 30 }, long: { 'amp.heatHalfLife': 300 },
});

// Quality tiers are partial: ids they do not name take the schema default (High is the defaults).
// Personal-preference entries (preset: false) are never set by presets.
// Ultra and Extreme are render_post's measured retune (2026-10-07: headless Chrome, WebGPU,
// M4 Max, 3840x2160 at dpr 1, full dataset at the tip): Ultra 78 fps overview / 66 close;
// Extreme 31 fps overview at 97% GPU utilisation. Root's headed run on the 4K display
// (Chrome 154, 120 Hz) measured Ultra at 59–65 fps in the close view with four cascades, so
// Ultra now uses three 4096 cascades (the fourth cost 1.1 ms; map size and bicubic ~0 ms).
// See docs/landscape.md for the final measurements.
// October 19, 2026: High, Ultra and Extreme use SMAA instead of TRAA and SSAO instead of GTAO,
// and Extreme drops motion blur. TRAA blended jittered frames over spikes thinner than a pixel,
// which softened them and kept changing the frame with the camera still; GTAO without TRAA left
// dark blotches between the spikes; motion blur smeared every move.
export const QUALITY_PRESETS = deepFreeze({
  Performance: {
    'display.scale': 0.75,
    'display.aa': 'fxaa',
    'light.shadows': false,
    'light.cascades': 2,
    'light.shadowMapSize': 1024,
    'fx.ao': 'off',
    'fx.aoSamples': 8,
    'fx.bloomMips': 4,
    'geo.tileBudget': 64,
    'geo.whaleShadows': false,
    'geo.pixelsPerCell': 6,
    'geo.columnPixels': 12,
    'geo.cardPixels': 0,
    'geo.cylinderSides': 8,
    'geo.instanceBudget': 250000,
  },
  Balanced: {
    'light.cascades': 2,
    'light.shadowMapSize': 2048,
    'fx.aoSamples': 8,
    'geo.tileBudget': 160,
    'geo.whaleShadows': false,
    'geo.pixelsPerCell': 4,
    'geo.columnPixels': 6,
    'geo.cardPixels': 2.6,
  },
  High: {},
  Ultra: {
    'light.cascades': 3,
    'light.shadowMapSize': 4096,
    'light.volumetric': true,
    'light.volumetricSteps': 32,
    'light.godRays': true,
    'geo.smoothing': 'bicubic',
  },
  Extreme: {
    'display.ssaa': 2,
    'light.cascades': 4,
    'light.shadowMapSize': 4096,
    'light.shadowFilter': 'pcf',
    'light.shadowSoftness': 1.5,
    'fx.aoSamples': 32,
    'fx.ssr': true,
    'fx.ssrSteps': 32,
    'light.volumetric': true,
    'light.volumetricSteps': 64,
    'light.godRays': true,
    'geo.smoothing': 'bicubic',
    'geo.subdivision': 2,
    'geo.columns': true,
    'geo.instanceBudget': 2000000,
    'geo.tileBudget': 320,
    'geo.pixelsPerCell': 2,
    'geo.cardPixels': 1.3,
  },
});

// Quality-tier values a retune replaced, with the settings revision that replaced them. The
// store saves every value, so a browser that saved a tier before a retune would keep the old
// value as a change of its own. Settings saved before a revision (toJSON writes
// SETTINGS_REVISION) load such a value as the tier's current one, unless the look sets it;
// settings saved since keep whatever was chosen by hand.
// Revision 2 (November 2026) took Performance from 96 to 64 resident tiles.
export const SETTINGS_REVISION = 2;
export const RETIRED_QUALITY_VALUES = deepFreeze([
  { revision: 1, values: {
    High: { 'display.aa': 'traa', 'fx.ao': 'gtao' },
    Ultra: { 'display.aa': 'traa', 'fx.ao': 'gtao' },
    Extreme: { 'display.aa': 'traa', 'fx.ao': 'gtao', 'fx.motionBlur': true },
  } },
  { revision: 2, values: { Performance: { 'geo.tileBudget': 96 } } },
]);

// The data looks (Outputs, Money map, Linear, Paper) share one plain stage: a high white sun
// over a flat background with no sky, haze or glow, square boxes, the grid and the now plane,
// so what differs between them is the data they show and how.
const STUDIO = deepFreeze({
  ...TIME_OF_DAY.day, ...SKY.off, ...HAZE.none, ...SHADOWS.on, ...GLOW.off, ...CELL_SHAPES.boxes, ...FLASHES.subtle,
  'color.background': '#1e2126', 'color.ground': '#15171b', 'color.toneMapping': 'neutral',
  'light.emissive': 0.3, 'light.albedo': 0.9, 'light.rim': 0, 'amp.nowPlane': 0.2, 'display.grid': true,
});

// Looks are partial too and win over the quality tier for the ids they name, so a look may
// switch on an effect that defines it (god rays in Golden hour). Landscape is the schema
// defaults; BitcoinTimelapse.com (named Film until October 2026) is unchanged from when it was
// one of the single-axis presets.
export const LOOK_PRESETS = deepFreeze({
  Landscape: {},
  'BitcoinTimelapse.com': {
    'color.palette': 'film',
    'color.reverse': false,
    'color.measure': 'density',
    'color.offset': 30,
    'color.upper': 500,
    'color.gamma': 1,
    'color.whiteHot': true,
    'color.whiteHotBTC': 10,
    'color.background': '#000000',
    'color.ground': '#000000',
    'color.heat': '#ffffff',
    'color.hueShift': 0,
    'color.saturation': 1,
    'color.contrast': 1,
    'color.temperature': 0,
    'color.tint': 0,
    'color.lift': 0,
    'color.liftColor': '#ffffff',
    'color.gradeGamma': 1,
    'color.gain': 1,
    'color.gainColor': '#ffffff',
    'color.toneMapping': 'none',
    'color.exposureMode': 'manual',
    'color.exposure': 1,
    'color.lutIntensity': 0,
    'color.p3': false,
    'amp.edgeGlow': 0,
    'amp.nowPlane': 0,
    'geo.smoothing': 'none',
    'geo.stepped': true,
    'geo.columns': false,
    'light.albedo': 0,
    'light.emissive': 1,
    'light.sunIntensity': 0,
    'light.ambient': 0,
    'light.rim': 0,
    'light.floorReflection': 0,
    'light.shadows': false,
    'light.fogDensity': 0,
    'light.volumetric': false,
    'light.godRays': false,
    'light.sky': false,
    'light.stars': false,
    'fx.ao': 'off',
    'fx.ssgi': false,
    'fx.ssr': false,
    'fx.bloom': false,
    'fx.dof': false,
    'fx.motionBlur': false,
    'fx.grain': 0,
    'fx.chromatic': 0,
    'fx.vignette': 0,
    'display.aa': 'none',
    'display.ssaa': 1,
    'display.scale': 1,
    'display.grid': false,
  },
  Daylight: {
    ...TIME_OF_DAY.day, ...HAZE.light, ...GLOW.off, ...SHADOWS.on,
    'light.shadowSoftness': 0.6,
    'color.palette': 'viridis', 'color.background': '#c9d8ee', 'color.ground': '#3b3f48',
    'light.emissive': 0.15, 'light.albedo': 0.95, 'light.roughness': 0.8, 'light.rim': 0,
    'color.toneMapping': 'neutral', 'display.grid': true, 'amp.nowPlane': 0.1,
  },
  'Golden hour': {
    ...TIME_OF_DAY.sunset, ...HAZE.thick, ...GLOW.soft, ...SHADOWS.on,
    'light.shadowSoftness': 1.2, 'light.godRays': true, 'light.godRaysIntensity': 1.2,
    'color.palette': 'inferno', 'color.background': '#2a1a1a', 'color.ground': '#1a1210',
    'light.emissive': 0.25, 'light.albedo': 0.9, 'color.temperature': 0.25, 'fx.vignette': 0.25,
  },
  // Empty cells are water; the palette starts at sand, so a cell with one output is land. The
  // colour scale runs from 1 to 25 (the film's runs to 500): at the tip half the land cells
  // have a weighted density below 4 and a tenth above 17, so brown sits near 5 and green
  // starts near 10. Morning light from the genesis side, mist and a sea to the horizon give
  // it depth; ambient occlusion darkens the creases and a light grade adds colour.
  Earth: {
    ...TIME_OF_DAY.morning, ...SKY.on, ...HAZE.mist, ...SHADOWS.on, ...GLOW.soft, ...CELL_SHAPES.smooth,
    'color.palette': 'earth', 'color.whiteHot': false, 'color.ground': '#1d5a98', 'color.background': '#7eabef',
    'color.offset': 1, 'color.upper': 25,
    'color.toneMapping': 'neutral', 'color.saturation': 1.1, 'color.contrast': 1.05,
    'light.emissive': 0.1, 'light.albedo': 0.95, 'light.roughness': 0.9, 'light.rim': 0,
    'light.shadowSoftness': 0.8, 'fx.aoIntensity': 1.5, 'amp.nowPlane': 0.1, 'geo.groundHorizon': true,
  },
  Whales: {
    ...TIME_OF_DAY.sunrise, ...BIG_COINS.taller,
    'amp.measure': 'value', 'color.palette': 'magma', 'color.whiteHot': true,
    'amp.curve': 'log', 'amp.exposure': 0.5, 'amp.reference': 50000, 'amp.exaggeration': 16,
    'color.offset': 2, 'color.upper': 20000,
  },
  Pulse: {
    ...TIME_OF_DAY.night, ...SKY.off, ...HAZE.none, ...FLASHES.strong, ...FLASH_TRAIL.long, ...GLOW.normal,
    'color.background': '#060a14', 'color.ground': '#000000',
    'color.palette': 'grey', 'color.upper': 5000, 'color.gamma': 1.6,
    'light.emissive': 0.25, 'light.albedo': 0.5, 'light.rimColor': '#b8c0cc',
    'color.heat': '#ffd27a', 'amp.heatFloor': 0.5,
    'amp.edgeGlow': 0, 'amp.nowPlane': 0.25, 'display.grid': false,
  },
  Outputs: { ...STUDIO, 'amp.measure': 'count', 'color.palette': 'cividis', 'color.whiteHot': false },
  // Colour by value: the transfer starts at 1 BTC, so the cells below it (most of them) take
  // ember's grey and the colour marks where the money is; 2,000 BTC and more is pale yellow.
  'Money map': {
    ...STUDIO, 'amp.measure': 'count', 'color.measure': 'value', 'color.palette': 'ember', 'color.whiteHot': false,
    'color.offset': 1, 'color.upper': 2000,
  },
  // Height in proportion to weighted density: 100,000 is 40 units tall. At the tip the densest
  // level-0 cell (2023 dust) holds about 148,000, so it stands about 60 units high; coarser
  // levels show the mean of their cells and stand lower from far away.
  Linear: { ...STUDIO, 'amp.curve': 'linear', 'amp.reference': 100000, 'amp.exaggeration': 40, 'amp.floor': 0.1 },
  Paper: {
    ...STUDIO, 'color.palette': 'grey', 'color.reverse': true, 'color.gamma': 0.7, 'color.whiteHot': false,
    'color.background': '#f4f3ee', 'color.ground': '#ffffff', 'color.heat': '#d8322a', 'color.exposure': 0.8,
    'light.shadowSoftness': 1.5, 'light.roughness': 0.9,
  },
});

// Both axes in one map, so applyPreset(name) accepts a look or a quality name.
export const PRESETS = deepFreeze({ ...LOOK_PRESETS, ...QUALITY_PRESETS });
