const usage = "usage: plan.mjs <stored run directory> <output directory> <whole|sections> [issuesPerSection] [--limits <contextTokens>:<maxOutputTokens>]";

function positiveInteger(text) {
  const value = Number(text);
  if (!/^[0-9]+$/u.test(text) || !Number.isSafeInteger(value) || value < 1) throw new Error(usage);
  return value;
}

export function parseArguments(args) {
  const positional = [];
  let limits;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--limits") {
      const parts = args[++i]?.split(":");
      if (limits !== undefined || parts?.length !== 2) throw new Error(usage);
      limits = parts.map(positiveInteger);
    } else {
      if (arg.startsWith("--")) throw new Error(usage);
      positional.push(arg);
    }
  }
  const [source, output, variant, size = "13"] = positional;
  if (!source || !output || !["whole", "sections"].includes(variant) || positional.length > 4) throw new Error(usage);
  const issuesPerSection = positiveInteger(size);
  if (variant === "sections" && issuesPerSection > 500) throw new Error(usage);
  return { source, output, variant, issuesPerSection, limits };
}
