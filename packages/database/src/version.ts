export const LATEST_SCHEMA_VERSION = '0033_task_monthly_indexes';

export interface MigrationVersion {
  readonly id: string;
}

export interface MigrationManifestEntry extends MigrationVersion {
  readonly checksum: string;
}

/** 编译期清单：就绪检查据此核对已执行的迁移，不读取 SQL 文件。新增迁移时同步追加并更新校验和。 */
export const MIGRATION_MANIFEST: readonly MigrationManifestEntry[] = [{
  id: '0001_foundation',
  checksum: 'aa3dce4d7441db07e1e5fc69256d03b1ce6957a4d0648cc3043a5a2057685fd1',
}, {
  id: '0002_accounts_grants',
  checksum: '2c5dec42169adffda5ea093b2df9b275f2b3609e7a519e099cf71025d3774bf5',
}, {
  id: '0003_collector_usage',
  checksum: '991317c5c81ebec8acae726e94a8e727dd3c472f221171c1b71be282ac72458c',
}, {
  id: '0004_tasks_digests',
  checksum: 'a589b4eb7ab55fa64062278e970d0eb89f00b22a69607e65f35549b2170179d5',
}, {
  id: '0005_push_rules',
  checksum: '8ce1a923d96c34ded470629ea288be1e49ecfe28f5f1db1a106fd4a1bf278e38',
}, {
  id: '0006_push_outbox',
  checksum: 'ca5bd7aca4bf64ca7d933db49c69d26b0bc664850c3e64b97928a089e906a679',
}, {
  id: '0007_member_channels',
  checksum: '4e6fa124ff5af44093bbbff1b8ed63b9ab1bd6a007bfcc1bec3d05fe54d371a6',
}, {
  id: '0008_weekly_email',
  checksum: 'd7a5f57276b40db296424cc315ed0563213eb22fc4efd87ed49e6a875468aa32',
}, {
  id: '0009_system_sources',
  checksum: 'db76c8f7b9f418cb02f71f9c5c603b34e6e56253be6975d8f92b8b0efd91e21e',
}, {
  id: '0010_api_key_audit',
  checksum: '7a211dc7876e9f9f9b26e5c79719ab430edade2d7a496f1a7059a3cbcfe624fc',
}, {
  id: '0011_value_models',
  checksum: '5fa231e627d68df346f19b2dd1ce37cf9b8d3a126e5ce6d9744cf3075f8b81dc',
}, {
  id: '0012_git_evidence',
  checksum: '2b60c65f5630d33176a534b72ad4407f8e6e7c1cd9dc1eadcf47e3f1c1c82137',
}, {
  id: '0013_evidence_refresh',
  checksum: '05e4377efafd8de9d0c87455ae73c96d06be322dd0fd2aac4a009d331df87bba',
}, {
  id: '0014_reassessment_reviews',
  checksum: '6f4f3958b72541755765aae63fe499c052df53763aaf910add42a17faceb5371',
}, {
  id: '0015_skills_reports',
  checksum: 'a6f69b0485542177911d30c6115046ca34e764f74a783e4f0e05742909b720c4',
}, {
  id: '0016_price_books',
  checksum: 'b721578d98be1b6c44af4cf1d642c7dea7ab91ca60325d3c5449a2e719227a7b',
}, {
  id: '0017_liekan_integration',
  checksum: '21f4ae316a560a21d72b93f09ffc8fe1fc5993f7025a1f9e655e4a00eca390bf',
}, {
  id: '0018_system_usage',
  checksum: '7e45add159799e19387007f408bc75e0a4d0d4088d4d3fbb21c43555884e0606',
}, {
  id: '0019_collector_diagnostics',
  checksum: 'a6cb8bfb9ffc373d2a3be9ca6656e56ba7d3ec9124a1327c0b83f2bfc97624ad',
}, {
  id: '0020_llm_request_ids',
  checksum: '086122f45ba5764648b0b14efaebbf5961009c85452912a465232cbd8058930f',
}, {
  id: '0021_feishu_card_receipts',
  checksum: '5380b7054dbffcfbc8ac6bb876cd4bf2972f0af13b88bb6db1a667b4f3c13d29',
}, {
  id: '0022_okr_management',
  checksum: 'e55f34a266c0d1aab7548b90709614b97953c46b631a25ae74ab8607d4dac5ef',
}, {
  id: '0023_site_settings',
  checksum: '14e3391698d3a161a3f5798a5316a05384bd2d280701e8af6ba6a3c4d305aa87',
}, {
  id: '0024_admin_cli_tokens',
  checksum: '3b7d941757bf32b652028d550c486e8ae8818a46cc03a3d7dfba604568c676b5',
}, {
  id: '0025_web_releases',
  checksum: 'f5d8d9e61dbd1507b834fde90e2b599cdad82b7ac1e0c3231ec088e94810c030',
}, {
  id: '0026_web_releases_v2',
  checksum: '01ff71103761eeb186fba93d9b307ffebf5d0ffe1bb105e0300610a991e4cac7',
}, {
  id: '0027_collector_policy_heartbeat',
  checksum: '85e0405549344b853200a64f0599c850f81122ca39ed610e1004daae335b3227',
}, {
  id: '0028_multi_tool_collectors',
  checksum: 'b217561f0f011c3c25c3a5610dee135182a843f1273c041cb424f3cb75aae930',
}, {
  id: '0029_ai_workbenches',
  checksum: '578353091a2963832639bd18b132c2efb106a5ab26b8c3b52e5c417bcd70bbd7',
}, {
  id: '0030_permanent_admin_cli_tokens',
  checksum: '5979391bbd4dcb478072dd8e341de50111947295e0a93ab4c7c8bbc0a9635ecc',
}, {
  id: '0031_admin_username',
  checksum: 'a80fc1731b62cc53b7104e10dda4a426e650df2aa0fa54df1fa5a22915453fbb',
}, {
  id: '0032_session_summaries_and_llm_settings',
  checksum: '472312df8bac7daf82d6e21b1ae1b44772a13eb360b3ea3a621363b57c574906',
}, {
  id: '0033_task_monthly_indexes',
  checksum: '8a73ac5c684e59ed29b634fe91b452e5be03ded5190ac4f9f265f036cbbccfcd',
}];

const ID = /^\d{4}_[a-z0-9_]+$/;

/** 迁移编号必须连续递增、唯一，否则拒绝执行。 */
export function validateMigrationHistory(history: readonly MigrationVersion[]): void {
  history.forEach((entry, index) => {
    if (!ID.test(entry.id)) throw new Error(`Invalid migration id: ${entry.id}`);
    const sequence = Number(entry.id.slice(0, 4));
    if (sequence !== index + 1) throw new Error(`Migration ${entry.id} is out of order`);
  });
}
