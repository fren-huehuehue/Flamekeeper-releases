// The known settings in enshrouded_server.json. Ranges follow Keen's server documentation; the editor clamps the
// slider to them but keeps any value already in the file. Unknown keys are never touched, so a newer server
// version with extra settings keeps working.

export type FieldKind = 'text' | 'int' | 'factor' | 'bool' | 'choice' | 'minutes' | 'tags';

export interface Field {
  key: string;
  label: string;
  help: string;
  kind: FieldKind;
  def: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  choices?: [value: string, label: string][];
}

export interface FieldGroup {
  title: string;
  fields: Field[];
}

export const NsPerMinute = 60_000_000_000;

// The values the server accepts in "tags" (its DedicatedServerTagFlag enum); anything else stops it on start
export const Tags = [
  'English', 'German', 'French', 'Italian', 'Japanese', 'Korean', 'Polish', 'Portuguese', 'Russian', 'Spanish',
  'Thai', 'Turkish', 'Ukrainian', 'Chinese', 'Taiwanese', 'LookingForPlayers', 'BaseBuilding', 'Exploration', 'Roleplay',
];

// The same values as the editor groups them: the language players speak, and what kind of server it is
export const TagGroups: [title: string, tags: [value: string, label: string][]][] = [
  ['Language', Tags.slice(0, 15).map((t) => [t, t])],
  ['Play style', [['LookingForPlayers', 'Looking for players'], ['BaseBuilding', 'Base building'], ['Exploration', 'Exploration'], ['Roleplay', 'Roleplay']]],
];

const factor = (key: string, label: string, help: string, def: number, min: number, max: number): Field =>
  ({ key, label, help, kind: 'factor', def, min, max, step: 0.05 });
const bool = (key: string, label: string, help: string, def: boolean): Field => ({ key, label, help, kind: 'bool', def });
const choice = (key: string, label: string, help: string, def: string, choices: [string, string][]): Field =>
  ({ key, label, help, kind: 'choice', def, choices });
const minutes = (key: string, label: string, help: string, def: number, min: number, max: number): Field =>
  ({ key, label, help, kind: 'minutes', def: def * NsPerMinute, min, max, step: 1 });
const amounts: [string, string][] = [['Few', 'Few'], ['Normal', 'Normal'], ['Many', 'Many'], ['Extreme', 'Extreme']];

// Top level (the "General" tab)
export const General: FieldGroup[] = [
  {
    title: 'Server', fields: [
      { key: 'name', label: 'Server name', help: 'Name players see in the server list.', kind: 'text', def: 'Enshrouded Server' },
      { key: 'slotCount', label: 'Player slots', help: 'Maximum number of players at the same time, 1 to 16.', kind: 'int', def: 16, min: 1, max: 16, step: 1 },
      { key: 'tags', label: 'Tags', help: 'Shown in the server list. The server refuses to start with any other value.', kind: 'tags', def: '', choices: Tags.map((t) => [t, t]) },
    ],
  },
  {
    title: 'Network', fields: [
      { key: 'ip', label: 'IP address', help: '0.0.0.0 listens on all network adapters. Only change with multiple networks.', kind: 'text', def: '0.0.0.0' },
      { key: 'queryPort', label: 'Query port (UDP)', help: 'Forward this port in the router and allow it in Windows Firewall. Default 15637.', kind: 'int', def: 15637, min: 1024, max: 65535, step: 1 },
    ],
  },
  {
    title: 'Chat', fields: [
      bool('enableTextChat', 'Text chat', 'Allow text chat in game.', false),
      bool('enableVoiceChat', 'Voice chat', 'Allow voice chat in game.', false),
      choice('voiceChatMode', 'Voice chat mode', 'Proximity: only players nearby. Global: everyone.', 'Proximity', [['Proximity', 'Proximity'], ['Global', 'Global']]),
    ],
  },
  {
    title: 'Folders', fields: [
      { key: 'saveDirectory', label: 'Savegame folder', help: 'Relative to the server folder. Default ./savegame.', kind: 'text', def: './savegame' },
      { key: 'logDirectory', label: 'Log folder', help: 'Relative to the server folder. Default ./logs.', kind: 'text', def: './logs' },
    ],
  },
];

export const Presets: [value: string, label: string, help: string][] = [
  ['Default', 'Default', 'The normal Enshrouded experience.'],
  ['Relaxed', 'Relaxed', 'Less combat and survival pressure; more building and exploring.'],
  ['Hard', 'Hard', 'Stronger enemies and stricter survival rules.'],
  ['Survival', 'Survival', 'The toughest: enemies, hunger and cold all hit hard.'],
  ['Custom', 'Custom', 'All values below are used.'],
];

// gameSettings (the "Gameplay" tab); the server only applies them with gameSettingsPreset = Custom
export const Game: FieldGroup[] = [
  {
    title: 'Player', fields: [
      factor('playerHealthFactor', 'Health', 'Multiplier for maximum health.', 1, 0.25, 4),
      factor('playerManaFactor', 'Mana', 'Multiplier for maximum mana.', 1, 0.25, 4),
      factor('playerStaminaFactor', 'Stamina', 'Multiplier for maximum stamina.', 1, 0.25, 4),
      factor('playerBodyHeatFactor', 'Body heat', 'How long you can stand the cold. Higher = longer.', 1, 0.5, 2),
      factor('playerDivingTimeFactor', 'Diving time', 'How long you can stay under water.', 1, 0.5, 2),
      bool('enableDurability', 'Durability', 'Weapons and tools wear out with use.', true),
      bool('enableGliderTurbulences', 'Glider turbulence', 'Wind shakes the glider.', true),
    ],
  },
  {
    title: 'Survival and food', fields: [
      bool('enableStarvingDebuff', 'Starving', 'Without food you get a debuff after a while.', false),
      minutes('fromHungerToStarving', 'Hungry to starving', 'Minutes between hungry and starving.', 10, 5, 20),
      factor('foodBuffDurationFactor', 'Food buff duration', 'How long food bonuses last.', 1, 0.5, 2),
      factor('shroudTimeFactor', 'Time in the Shroud', 'How long you can stay in the Shroud.', 1, 0.5, 2),
      choice('tombstoneMode', 'On death', 'What stays behind in your tombstone.', 'AddBackpackMaterials',
        [['AddBackpackMaterials', 'Backpack materials'], ['Everything', 'Everything'], ['NoTombstone', 'No tombstone (lose nothing)']]),
      choice('curseModifier', 'Shroud curse', 'Chance and severity of the curse after too long in the Shroud.', 'Normal',
        [['Easy', 'Easy'], ['Normal', 'Normal'], ['Hard', 'Hard']]),
    ],
  },
  {
    title: 'Enemies', fields: [
      factor('enemyDamageFactor', 'Enemy damage', '', 1, 0.25, 5),
      factor('enemyHealthFactor', 'Enemy health', '', 1, 0.25, 4),
      factor('enemyStaminaFactor', 'Enemy stamina', 'How quickly enemies get exhausted (lower = sooner).', 1, 0.5, 2),
      factor('enemyPerceptionRangeFactor', 'Enemy perception range', 'How far away enemies notice you.', 1, 0.5, 2),
      factor('threatBonus', 'Aggression', 'How often enemies attack.', 1, 0.25, 4),
      choice('randomSpawnerAmount', 'Enemy amount', 'How many enemies spawn in the world.', 'Normal', amounts),
      choice('aggroPoolAmount', 'Simultaneous attackers', 'How many enemies come at you at once.', 'Normal', amounts),
      bool('pacifyAllEnemies', 'Passive enemies', 'Enemies only attack after you attack them.', false),
      choice('tamingStartleRepercussion', 'Failed taming', 'What happens when an animal gets startled while taming.', 'LoseSomeProgress',
        [['KeepProgress', 'Keep progress'], ['LoseSomeProgress', 'Lose some progress'], ['LoseAllProgress', 'Lose all progress']]),
    ],
  },
  {
    title: 'Bosses', fields: [
      factor('bossDamageFactor', 'Boss damage', '', 1, 0.2, 5),
      factor('bossHealthFactor', 'Boss health', '', 1, 0.2, 5),
    ],
  },
  {
    title: 'World', fields: [
      minutes('dayTimeDuration', 'Day length', 'In minutes.', 30, 2, 60),
      minutes('nightTimeDuration', 'Night length', 'In minutes.', 12, 2, 60),
      choice('weatherFrequency', 'Weather', 'How often the weather changes.', 'Normal',
        [['Disabled', 'Off'], ['Rare', 'Rare'], ['Normal', 'Normal'], ['Often', 'Often']]),
      choice('fishingDifficulty', 'Fishing', 'Difficulty of the fishing minigame.', 'Normal',
        [['VeryEasy', 'Very easy'], ['Easy', 'Easy'], ['Normal', 'Normal'], ['Hard', 'Hard'], ['VeryHard', 'Very hard']]),
    ],
  },
  {
    title: 'Resources and production', fields: [
      factor('miningDamageFactor', 'Mining and chopping', 'Damage to blocks and trees; higher = faster.', 1, 0.5, 2),
      factor('resourceDropStackAmountFactor', 'Resource yield', 'How much you get per block, plant or enemy.', 1, 0.25, 2),
      factor('plantGrowthSpeedFactor', 'Plant growth speed', '', 1, 0.25, 2),
      factor('factoryProductionSpeedFactor', 'Crafting station speed', 'Ovens, looms and the like.', 1, 0.25, 2),
    ],
  },
  {
    title: 'Progression', fields: [
      factor('experienceCombatFactor', 'XP from combat', '', 1, 0.25, 2),
      factor('experienceMiningFactor', 'XP from mining', '', 1, 0, 2),
      factor('experienceExplorationQuestsFactor', 'XP from exploring and quests', '', 1, 0.25, 2),
      factor('perkCostFactor', 'Upgrade cost', 'Runes for weapon upgrades.', 1, 0.25, 2),
      factor('perkUpgradeRecyclingFactor', 'Recycling refund', 'Share of runes you get back when recycling.', 0.5, 0, 1),
    ],
  },
];

// User groups: players land in the group whose password they connect with
export const Permissions: [key: string, label: string, help: string][] = [
  ['canKickBan', 'Kick and ban', 'Can kick and ban other players from the server.'],
  ['canAccessInventories', 'Open chests', "Can open other players' chests and storage."],
  ['canEditWorld', 'Edit world', 'Can change terrain and blocks outside bases. Turning this off also turns off Edit bases.'],
  ['canEditBase', 'Edit bases', "Can build in other players' bases. Turning this on also turns on Edit world, which it needs."],
  ['canExtendBase', 'Extend bases', 'Can place Flame Altars and extend bases.'],
];

export const AllGame: Field[] = Game.flatMap((g) => g.fields);
