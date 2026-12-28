#!/usr/bin/env node
/**
 * Advanced Environment Manager for NeuroLink Project
 *
 * Safely manages .env files with backup, merge, and validation capabilities.
 * Ensures no existing configuration is lost during updates.
 */

import fs from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";
import { PROVIDER_DESCRIPTORS } from "../../src/lib/factories/providerDescriptors.js";
import { satisfiesFallbacks } from "../../src/lib/utils/providerConfig.js";
import type { ProviderDescriptor } from "../../src/lib/types/index.js";

/** Parsed contents of a .env-style file: raw key/value string pairs. */
type EnvMap = Record<string, string>;

/** Report produced by {@link EnvironmentManager.validateEnvironment}. */
type EnvironmentValidation = {
  configured: string[];
  missing: string[];
  providers: Record<string, boolean>;
  warnings: string[];
  recommendations: string[];
};

/**
 * True when the .env sets any variable a provider reads for its endpoint,
 * model or key — the signal available for providers that need no credential.
 */
const declaresAnyEnvVar = (
  vars: ProviderDescriptor["envVars"],
  env: EnvMap,
): boolean =>
  [
    vars.apiKey,
    ...(vars.fallbacks ?? []),
    vars.baseURL,
    ...(vars.baseURLFallbacks ?? []),
    vars.model,
    ...(vars.modelFallbacks ?? []),
  ].some((name) => !!name && !!env[name]);

/**
 * Configured providers that earn the full provider-count share of the score.
 * The catalog carries dozens of providers and nobody configures them all, so
 * dividing by the catalog size made the score a rounding error.
 */
const FULL_SCORE_PROVIDER_COUNT = 5;

/** Where an {@link EnvironmentManager} reads and writes; each has a default. */
type EnvironmentManagerOptions = {
  envFile?: string;
  envExample?: string;
  backupDir?: string;
  legacyBackupDir?: string;
  /** The home folder the default backup folder lies in. */
  homeDir?: string;
};

/** A backup found by {@link EnvironmentManager.findBackups}. */
type EnvironmentBackup = {
  file: string;
  path: string;
  metadata?: { timestamp: string; variableCount: number; size: number };
};

/**
 * Backups are kept outside the working tree, in a folder of the user's own:
 * one per project folder, so two checkouts never mix their backups.
 */
const defaultBackupDir = (projectDir: string, homeDir: string): string =>
  path.join(
    homeDir,
    ".neurolink",
    "env-backups",
    `${path.basename(projectDir)}-${crypto
      .createHash("sha256")
      .update(projectDir)
      .digest("hex")
      .slice(0, 12)}`,
  );

class EnvironmentManager {
  envFile: string;
  envExample: string;
  backupDir: string;
  /** Where earlier versions kept backups; still listed, never written. */
  legacyBackupDir: string;
  validationRules: Record<string, any>;

  constructor(options: EnvironmentManagerOptions = {}) {
    this.envFile = options.envFile ?? ".env";
    this.envExample = options.envExample ?? ".env.example";
    const projectDir = path.dirname(path.resolve(this.envFile));
    this.backupDir =
      options.backupDir ??
      defaultBackupDir(projectDir, options.homeDir ?? os.homedir());
    this.legacyBackupDir =
      options.legacyBackupDir ?? path.join(projectDir, "env-backups");
    this.validationRules = {
      required: [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GOOGLE_AI_API_KEY",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
      ],
      optional: [
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_SERVICE_ACCOUNT_KEY",
        "AZURE_OPENAI_API_KEY",
        "AZURE_OPENAI_ENDPOINT",
        "HUGGINGFACE_API_KEY",
        "MISTRAL_API_KEY",
      ],
    };
  }

  async setupEnvironment() {
    console.log("🔧 Starting safe environment setup...");
    console.log("📋 This process will:");
    console.log("  ✅ Backup existing .env file (if present)");
    console.log("  ✅ Add missing variables from .env.example");
    console.log("  ✅ Preserve all existing configurations");
    console.log("  ✅ Validate provider configurations");

    try {
      // Check if .env already exists
      const envExists = await this.fileExists(this.envFile);

      if (envExists) {
        console.log("\n📋 Existing .env file detected - entering safe mode");
        await this.safeEnvironmentUpdate();
      } else {
        console.log("\n📄 No .env file found - creating from template");
        await this.createFromExample();
      }

      // Validate environment
      const validation = await this.validateEnvironment();
      this.reportValidation(validation);

      console.log("\n🎉 Environment setup complete!");
      return validation;
    } catch (error: any) {
      console.error("❌ Environment setup failed:", error.message);
      throw error;
    }
  }

  async safeEnvironmentUpdate() {
    console.log("🔄 Performing safe environment update...");

    // Create backup first
    const backupFile = await this.backupExistingEnv();
    console.log(`💾 Backup created: ${backupFile}`);

    // Parse existing and template files
    const existing = await this.parseEnvFile(this.envFile);
    const template = await this.parseEnvFile(this.envExample);

    console.log(
      `📊 Current .env has ${Object.keys(existing).length} variables`,
    );
    console.log(`📊 Template has ${Object.keys(template).length} variables`);

    // Find new variables to add
    const newVars = Object.keys(template).filter((key) => !(key in existing));
    const preservedVars = Object.keys(existing);

    if (newVars.length > 0) {
      console.log(`\n📝 Adding ${newVars.length} new variables:`);
      newVars.forEach((key) => {
        const value = template[key];
        const displayValue = this.maskSensitiveValue(key, value);
        console.log(`  + ${key}=${displayValue}`);
      });

      // Merge configurations (existing values take priority)
      const merged = { ...template, ...existing };

      // Write updated .env file
      await this.writeEnvFile(merged);
      console.log("✅ Updated .env file with new variables");
    } else {
      console.log("✅ No new variables to add - .env is up to date");
    }

    console.log(
      `\n📊 Final .env has ${preservedVars.length + newVars.length} variables:`,
    );
    console.log(`  - ${preservedVars.length} preserved from existing`);
    console.log(`  - ${newVars.length} added from template`);
  }

  async createFromExample() {
    console.log("📄 Creating .env from template...");

    try {
      await fs.copyFile(this.envExample, this.envFile);
      console.log("✅ .env file created from template");
      console.log("💡 Please edit .env to add your API keys and credentials");
    } catch (error: any) {
      console.error("❌ Failed to create .env from template:", error.message);
      throw error;
    }
  }

  async backupExistingEnv() {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupFile = path.join(this.backupDir, `.env.backup.${timestamp}`);
    const ownerOnly = { mode: 0o600 };

    try {
      // Only the owner may read the folder and what is in it.
      await fs.mkdir(this.backupDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.backupDir, 0o700);

      // Copy the file
      await fs.copyFile(this.envFile, backupFile);
      await fs.chmod(backupFile, ownerOnly.mode);

      // Create integrity hash
      const content = await fs.readFile(this.envFile, "utf-8");
      const hash = crypto.createHash("sha256").update(content).digest("hex");
      await fs.writeFile(`${backupFile}.hash`, hash, ownerOnly);

      // Create metadata
      const metadata = {
        timestamp: new Date().toISOString(),
        originalPath: path.resolve(this.envFile),
        backupPath: path.resolve(backupFile),
        hash,
        size: content.length,
        variableCount: content
          .split("\n")
          .filter(
            (line) =>
              line.trim() && !line.trim().startsWith("#") && line.includes("="),
          ).length,
      };

      await fs.writeFile(
        `${backupFile}.metadata.json`,
        JSON.stringify(metadata, null, 2),
        ownerOnly,
      );

      return backupFile;
    } catch (error: any) {
      console.error("❌ Failed to backup .env file:", error.message);
      throw error;
    }
  }

  async parseEnvFile(filePath: string): Promise<EnvMap> {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      const lines = content.split("\n");
      const env: EnvMap = {};

      for (const line of lines) {
        const trimmed = line.trim();

        // Skip comments and empty lines
        if (!trimmed || trimmed.startsWith("#")) {
          continue;
        }

        // Parse key=value pairs
        const match = trimmed.match(/^([^=]+)=(.*)$/);
        if (match) {
          const [, key, value] = match;
          env[key.trim()] = value.trim();
        }
      }

      return env;
    } catch (error: any) {
      if (error.code === "ENOENT") {
        console.warn(`⚠️  File ${filePath} not found`);
        return {};
      }
      throw error;
    }
  }

  async writeEnvFile(envObject: any) {
    try {
      // Read the template to preserve structure and comments
      const templateContent = await fs.readFile(this.envExample, "utf-8");
      const lines = templateContent.split("\n");
      const outputLines = [];

      for (const line of lines) {
        const trimmed = line.trim();

        // Preserve comments and empty lines
        if (!trimmed || trimmed.startsWith("#")) {
          outputLines.push(line);
          continue;
        }

        // Handle key=value pairs
        const match = trimmed.match(/^([^=]+)=/);
        if (match) {
          const key = match[1].trim();
          if (envObject[key] !== undefined) {
            outputLines.push(`${key}=${envObject[key]}`);
          } else {
            outputLines.push(line); // Keep template line as placeholder
          }
        } else {
          outputLines.push(line);
        }
      }

      await fs.writeFile(this.envFile, outputLines.join("\n"));
    } catch (error: any) {
      console.error("❌ Failed to write .env file:", error.message);
      throw error;
    }
  }

  async validateEnvironment(): Promise<EnvironmentValidation> {
    console.log("\n🔍 Validating environment configuration...");

    const env = await this.parseEnvFile(this.envFile);

    const providers: Record<string, boolean> = {};
    for (const d of PROVIDER_DESCRIPTORS) {
      if (d.envVars.optional || d.localRuntime) {
        // No credential is required here, but "configured" still has to mean
        // the .env says so: marking these true unconditionally made an empty
        // .env report three providers, which hid the no-providers warning.
        // Only Ollama is also probed, because a running daemon is a real
        // signal on its own.
        providers[d.name] =
          declaresAnyEnvVar(d.envVars, env) ||
          (d.name === "ollama" && (await this.checkOllamaStatus()));
        continue;
      }
      const { apiKey, fallbacks, extraRequired, extraRequiredFallbacks } =
        d.envVars;
      const hasPrimary =
        !!apiKey && (!!env[apiKey] || (fallbacks ?? []).some((v) => !!env[v]));
      const requiredOk =
        (extraRequired ?? []).every((v) => !!env[v]) ||
        satisfiesFallbacks(extraRequiredFallbacks, env);
      providers[d.name] = hasPrimary && requiredOk;
    }

    const validation: EnvironmentValidation = {
      configured: [],
      missing: [],
      providers,
      warnings: [],
      recommendations: [],
    };

    // Count configured providers
    validation.configured = Object.entries(validation.providers)
      .filter(([, configured]) => configured)
      .map(([name]) => name);

    validation.missing = Object.entries(validation.providers)
      .filter(([, configured]) => !configured)
      .map(([name]) => name);

    // Add warnings and recommendations
    if (validation.configured.length === 0) {
      validation.warnings.push(
        "No AI providers configured - add at least one API key",
      );
    }

    if (validation.configured.length < 3) {
      validation.recommendations.push(
        "Configure 3+ providers for better reliability",
      );
    }

    if (!env.OPENAI_API_KEY) {
      validation.recommendations.push(
        "OpenAI is recommended as the primary provider",
      );
    }

    return validation;
  }

  async checkOllamaStatus() {
    try {
      // Try to check if Ollama is running
      const { execSync } = await import("child_process");
      execSync("curl -s http://localhost:11434/api/tags", {
        timeout: 3000,
        stdio: "pipe",
      });
      return true;
    } catch {
      return false;
    }
  }

  reportValidation(validation: EnvironmentValidation) {
    console.log("\n📊 ENVIRONMENT VALIDATION RESULTS");
    console.log("=".repeat(50));
    console.log(
      `✅ Configured providers: ${validation.configured.length} of ${Object.keys(validation.providers).length} available`,
    );

    if (validation.configured.length > 0) {
      console.log(`\n🟢 Configured providers:`);
      validation.configured.forEach((provider) => {
        console.log(`  ✅ ${provider}`);
      });
    }

    // Listing every unconfigured provider printed dozens of lines, one per
    // catalog entry, and buried the warnings below.
    if (validation.missing.length > 0) {
      console.log(
        `\n⚪ ${validation.missing.length} other providers are not configured (docs/getting-started/providers/ lists the variables each one needs).`,
      );
    }

    if (validation.warnings.length > 0) {
      console.log(`\n⚠️  WARNINGS:`);
      validation.warnings.forEach((warning) => {
        console.log(`  ⚠️  ${warning}`);
      });
    }

    if (validation.recommendations.length > 0) {
      console.log(`\n💡 RECOMMENDATIONS:`);
      validation.recommendations.forEach((rec) => {
        console.log(`  💡 ${rec}`);
      });
    }

    console.log(
      `\n📈 Environment Score: ${this.calculateScore(validation)}/100`,
    );
  }

  calculateScore(validation: EnvironmentValidation) {
    const configuredWeight = 70; // 70% for having providers configured
    const diversityWeight = 20; // 20% for provider diversity
    const bestPracticeWeight = 10; // 10% for following best practices

    const configuredScore =
      Math.min(validation.configured.length / FULL_SCORE_PROVIDER_COUNT, 1) *
      configuredWeight;
    const diversityScore =
      Math.min(validation.configured.length / 3, 1) * diversityWeight;
    const bestPracticeScore = validation.configured.includes("openai")
      ? bestPracticeWeight
      : 0;

    return Math.round(configuredScore + diversityScore + bestPracticeScore);
  }

  maskSensitiveValue(key: string, value: string) {
    const sensitiveKeys = ["key", "secret", "token", "password", "credentials"];
    const isSensitive = sensitiveKeys.some((sensitive) =>
      key.toLowerCase().includes(sensitive),
    );

    if (isSensitive && value && value.length > 8) {
      return (
        value.substring(0, 4) +
        "*".repeat(value.length - 8) +
        value.substring(value.length - 4)
      );
    }

    return value;
  }

  async fileExists(filePath: string) {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** Backups in the current folder and in the one earlier versions used. */
  async findBackups(): Promise<EnvironmentBackup[]> {
    const found: EnvironmentBackup[] = [];
    let currentFolderError: unknown;
    for (const dir of new Set([this.backupDir, this.legacyBackupDir])) {
      let files: string[];
      try {
        files = await fs.readdir(dir);
      } catch (error: any) {
        if (error.code === "ENOENT") {
          continue;
        }
        // A problem in one folder must not hide the backups in the other.
        if (dir === this.backupDir) {
          currentFolderError = error;
          console.error(`❌ Could not read ${dir}: ${error.message}`);
        } else {
          console.warn(`⚠️  Could not read ${dir}: ${error.message}`);
        }
        continue;
      }
      for (const file of files.sort()) {
        if (!/^\.env\.backup\.[^.]+$/.test(file)) {
          continue;
        }
        const backup: EnvironmentBackup = { file, path: path.join(dir, file) };
        if (files.includes(`${file}.metadata.json`)) {
          // A broken side file costs the details, not the backup.
          try {
            const details = JSON.parse(
              await fs.readFile(`${backup.path}.metadata.json`, "utf-8"),
            );
            if (typeof details?.timestamp !== "string") {
              throw new Error("it holds no timestamp");
            }
            backup.metadata = details;
          } catch (error: any) {
            console.warn(
              `⚠️  Could not read the details of ${backup.path}: ${error.message}`,
            );
          }
        }
        found.push(backup);
      }
    }
    // "No backups found" would be wrong when the folder could not be read.
    if (currentFolderError && found.length === 0) {
      throw currentFolderError;
    }
    return found;
  }

  async listBackups() {
    console.log("💾 Available environment backups:");

    try {
      const backups = await this.findBackups();

      if (backups.length === 0) {
        console.log("  No backups found");
        // The folder is named after the checkout's path, so a checkout that
        // was moved or renamed left its backups in a neighbouring folder.
        console.log(
          `  If this checkout was moved or renamed, its earlier backups are in another folder of ${path.dirname(this.backupDir)}`,
        );
        return;
      }

      for (const { path: backupPath, metadata } of backups) {
        if (metadata) {
          console.log(`  📄 ${backupPath}`);
          console.log(
            `     Created: ${new Date(metadata.timestamp).toLocaleString()}`,
          );
          console.log(`     Variables: ${metadata.variableCount}`);
          console.log(`     Size: ${metadata.size} bytes`);
        } else {
          console.log(`  📄 ${backupPath} (no metadata)`);
        }
      }
    } catch (error: any) {
      console.error("❌ Failed to list backups:", error.message);
    }
  }
}

// Export for use as module
export { EnvironmentManager };

// CLI usage
if (import.meta.url === `file://${process.argv[1]}`) {
  const manager = new EnvironmentManager();

  try {
    if (process.argv.includes("--validate")) {
      const validation = await manager.validateEnvironment();
      manager.reportValidation(validation);
    } else if (process.argv.includes("--backup")) {
      if (await manager.fileExists(manager.envFile)) {
        const backupFile = await manager.backupExistingEnv();
        console.log(`✅ Backup created: ${backupFile}`);
      } else {
        console.log("❌ No .env file found to backup");
      }
    } else if (process.argv.includes("--list-backups")) {
      await manager.listBackups();
    } else {
      await manager.setupEnvironment();
    }
  } catch (error: any) {
    console.error("❌ Environment management failed:", error.message);
    process.exit(1);
  }
}
