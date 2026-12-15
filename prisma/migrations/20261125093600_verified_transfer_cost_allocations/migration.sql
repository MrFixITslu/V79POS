-- Exact immutable source-layer allocations for new verified transfers.
-- No historical transfer is promoted to verified status.
CREATE TABLE verified_transfer_cost_allocations (
  id TEXT PRIMARY KEY,
  transfer_line_id TEXT NOT NULL REFERENCES "StockTransferLine"(id) ON DELETE RESTRICT,
  parent_layer_id TEXT NOT NULL REFERENCES "InventoryCostLayer"(id) ON DELETE RESTRICT,
  allocation_index INTEGER NOT NULL CHECK (allocation_index >= 0 AND allocation_index < 100),
  quantity NUMERIC(18,4) NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(18,4) NOT NULL CHECK (unit_cost >= 0),
  received_layer_id TEXT UNIQUE REFERENCES "InventoryCostLayer"(id) ON DELETE RESTRICT,
  UNIQUE(transfer_line_id,parent_layer_id),
  UNIQUE(transfer_line_id,allocation_index)
);
CREATE INDEX verified_transfer_cost_parent_idx ON verified_transfer_cost_allocations(parent_layer_id);
