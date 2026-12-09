-- Dispatch Next — Backward-compatibility shim for `dofile(...)` loading (DIS-151 / DIS-163)
--
-- Canonical implementation lives at `rex/lua/dispatch/init.lua` as an Amber plugin.
-- Prefer installing via Amber: `{ "outfitter-dev/dispatch", main = "dispatch", opts = {} }`.
-- This wrapper preserves compatibility for existing `DISPATCH_REX_PALETTE` + `dofile(...)` configs.

local source = debug.getinfo(1, "S").source
local script_dir = source:match("^@?(.*/)") or "./"
local plugin = dofile(script_dir .. "../../rex/lua/dispatch/init.lua")
local opts = type(_G.DISPATCH_REX_PALETTE) == "table" and _G.DISPATCH_REX_PALETTE or {}

plugin.setup(opts, {
  dir = script_dir .. "../..",
  module_dir = script_dir .. "../..",
})

return plugin
