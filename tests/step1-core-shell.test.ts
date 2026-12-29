import test from 'node:test';
import assert from 'node:assert/strict';
import {
  partitionMobileNavItems,
  pickModuleNavIconKey,
  resolveEffectiveBuildMode,
  resolveShellCapabilities,
  resolveUnifiedAccountingTokens,
} from '../src/lib/coreShell.ts';
import { DEFAULT_DESIGN_TOKENS } from '../src/lib/defaults.ts';

test('resolveShellCapabilities strictly enforces SuperAdmin-only build & JSON upload gate', () => {
  const superAdmin = resolveShellCapabilities({
    isSuperAdmin: true,
    role: 'super_admin',
  });
  assert.equal(superAdmin.isSuperAdmin, true);
  assert.equal(superAdmin.canToggleBuildMode, true);
  assert.equal(superAdmin.canUploadModuleJson, true);
  assert.equal(superAdmin.canOpenSystemTools, true);
  assert.equal(superAdmin.canManageModules, true);

  for (const denied of [
    null,
    undefined,
    { isSuperAdmin: false, role: 'customer' },
    { isSuperAdmin: false, role: 'accounting' },
    { isSuperAdmin: false, role: 'viewer' },
    { isSuperAdmin: false, role: 'designer' },
    { isSuperAdmin: false, role: 'support' },
    // Defensive check: mismatched flag + role must fail closed
    { isSuperAdmin: true, role: 'customer' },
    { isSuperAdmin: false, role: 'super_admin' },
  ]) {
    const caps = resolveShellCapabilities(denied);
    assert.equal(caps.isSuperAdmin, false);
    assert.equal(caps.canToggleBuildMode, false);
    assert.equal(caps.canUploadModuleJson, false);
    assert.equal(caps.canOpenSystemTools, false);
    assert.equal(caps.canManageModules, false);
  }
});

test('resolveEffectiveBuildMode never activates build mode for non-SuperAdmin accounts', () => {
  assert.equal(
    resolveEffectiveBuildMode({ isSuperAdmin: true, role: 'super_admin' }, true),
    true
  );
  assert.equal(
    resolveEffectiveBuildMode({ isSuperAdmin: true, role: 'super_admin' }, false),
    false
  );
  assert.equal(
    resolveEffectiveBuildMode({ isSuperAdmin: false, role: 'customer' }, true),
    false
  );
  assert.equal(
    resolveEffectiveBuildMode({ isSuperAdmin: false, role: 'accounting' }, true),
    false
  );
  assert.equal(resolveEffectiveBuildMode(null, true), false);
});

test('pickModuleNavIconKey maps Austrian accounting module domains consistently', () => {
  assert.equal(pickModuleNavIconKey('uebersicht', 'Übersicht'), 'overview');
  assert.equal(pickModuleNavIconKey('epu', 'Unternehmen / EPU'), 'company');
  assert.equal(pickModuleNavIconKey('fahrzeuge', 'Fahrzeuge & Kfz'), 'vehicles');
  assert.equal(pickModuleNavIconKey('honorar', 'Honorarnoten'), 'honorar');
  assert.equal(pickModuleNavIconKey('lohnberuf', 'Lohn & Gehalt (L16)'), 'employment');
  assert.equal(pickModuleNavIconKey('pension', 'Pension'), 'pension');
  assert.equal(pickModuleNavIconKey('ams', 'AMS-Leistungen'), 'ams');
  assert.equal(pickModuleNavIconKey('immobilien', 'Vermietung E1b'), 'realestate');
  assert.equal(pickModuleNavIconKey('kapital', 'Kapital & Krypto'), 'capital');
  assert.equal(pickModuleNavIconKey('krankengeld', 'ÖGK Krankengeld'), 'sickpay');
  assert.equal(pickModuleNavIconKey('luf', 'Land- & Forstwirtschaft'), 'agriculture');
  assert.equal(pickModuleNavIconKey('rksv', 'Registrierkasse'), 'rksv');
  assert.equal(pickModuleNavIconKey('berichte', 'UVA & FinanzOnline'), 'reports');
  assert.equal(pickModuleNavIconKey('custom-domain', 'Sonstiges'), 'default');
});

test('partitionMobileNavItems keeps mobile bottom bar compact and reserves Mehr slot on overflow', () => {
  const three = partitionMobileNavItems(['A', 'B', 'C'], 4);
  assert.deepEqual(three.primary, ['A', 'B', 'C']);
  assert.deepEqual(three.overflow, []);

  const four = partitionMobileNavItems(['A', 'B', 'C', 'D'], 4);
  assert.deepEqual(four.primary, ['A', 'B', 'C', 'D']);
  assert.deepEqual(four.overflow, []);

  const six = partitionMobileNavItems(['A', 'B', 'C', 'D', 'E', 'F'], 4);
  assert.deepEqual(six.primary, ['A', 'B', 'C']);
  assert.deepEqual(six.overflow, ['D', 'E', 'F']);
});

test('resolveUnifiedAccountingTokens upgrades legacy Frozen Core hex palette to Deniz3 defaults while preserving custom palettes', () => {
  const upgraded = resolveUnifiedAccountingTokens({
    ...DEFAULT_DESIGN_TOKENS,
    colors: {
      background: '#F8FAFC',
      surface: '#FFFFFF',
      border: '#E2E8F0',
      text: '#0F172A',
      mutedText: '#64748B',
      primary: '#0F172A',
      accent: '#0284C7',
    },
  });
  assert.equal(upgraded.colors.background, '#F4F7F6');
  assert.equal(upgraded.colors.primary, '#157A6E');
  assert.equal(upgraded.colors.accent, '#C76B35');

  const custom = resolveUnifiedAccountingTokens({
    ...DEFAULT_DESIGN_TOKENS,
    colors: {
      ...DEFAULT_DESIGN_TOKENS.colors,
      primary: '#1E40AF',
    },
  });
  assert.equal(custom.colors.primary, '#1E40AF');

  const fromNull = resolveUnifiedAccountingTokens(null);
  assert.equal(fromNull.colors.primary, DEFAULT_DESIGN_TOKENS.colors.primary);
});
