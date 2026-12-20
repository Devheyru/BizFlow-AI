
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "graphql_public": {
          Tables: {
            [_ in never]: never
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "graphql":
{ Args: { "extensions"?: Json,"operationName"?: string,"query"?: string,"variables"?: Json }; Returns: Json
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        },"public": {
          Tables: {
            "customers": {
              Row: {
                "created_at": string,"email": string | null,"id": string,"name": string,"notes": string | null,"organization_id": string,"phone": string | null,"status": string,"updated_at": string
              }
              ComputedFields: never
              Insert: {
                "created_at"?: string,"email"?: string | null,"id"?: string,"name": string,"notes"?: string | null,"organization_id": string,"phone"?: string | null,"status"?: string,"updated_at"?: string
              }
              Update: {
                "created_at"?: string,"email"?: string | null,"id"?: string,"name"?: string,"notes"?: string | null,"organization_id"?: string,"phone"?: string | null,"status"?: string,"updated_at"?: string
              }
              Relationships: [
                {
                  foreignKeyName: "customers_organization_id_fkey"
                  columns: ["organization_id"]
                  isOneToOne: false
                  referencedRelation: "organizations"
                  referencedColumns: ["id"]
                }
              ]
            },"organization_tax_settings": {
              Row: {
                "default_tax_rate": number,"is_tax_inclusive": boolean,"organization_id": string,"tax_name": string,"updated_at": string,"updated_by": string
              }
              ComputedFields: never
              Insert: {
                "default_tax_rate"?: number,"is_tax_inclusive"?: boolean,"organization_id": string,"tax_name"?: string,"updated_at"?: string,"updated_by": string
              }
              Update: {
                "default_tax_rate"?: number,"is_tax_inclusive"?: boolean,"organization_id"?: string,"tax_name"?: string,"updated_at"?: string,"updated_by"?: string
              }
              Relationships: [
                {
                  foreignKeyName: "organization_tax_settings_organization_id_fkey"
                  columns: ["organization_id"]
                  isOneToOne: true
                  referencedRelation: "organizations"
                  referencedColumns: ["id"]
                }
              ]
            },"sale_sequences": {
              Row: {
                "created_at": string,"date_key": string,"last_number": number,"organization_id": string,"sequence_type": string,"updated_at": string
              }
              ComputedFields: never
              Insert: {
                "created_at"?: string,"date_key": string,"last_number"?: number,"organization_id": string,"sequence_type": string,"updated_at"?: string
              }
              Update: {
                "created_at"?: string,"date_key"?: string,"last_number"?: number,"organization_id"?: string,"sequence_type"?: string,"updated_at"?: string
              }
              Relationships: [
                {
                  foreignKeyName: "sale_sequences_organization_id_fkey"
                  columns: ["organization_id"]
                  isOneToOne: false
                  referencedRelation: "organizations"
                  referencedColumns: ["id"]
                }
              ]
            },"sales": {
              Row: {
                "created_at": string,"created_by": string,"currency": string,"customer_id": string | null,"id": string,"idempotency_hash": string,"idempotency_key": string,"is_tax_inclusive": boolean,"notes": string | null,"order_discount_amount": number,"organization_id": string,"payment_status": string,"sale_number": string,"status": string,"subtotal": number,"tax_amount": number,"tax_name": string,"tax_rate": number,"total_amount": number,"updated_at": string,"void_idempotency_hash": string | null,"void_idempotency_key": string | null,"void_reason": string | null,"voided_at": string | null,"voided_by": string | null
              }
              ComputedFields: never
              Insert: {
                "created_at"?: string,"created_by": string,"currency": string,"customer_id"?: string | null,"id"?: string,"idempotency_hash": string,"idempotency_key": string,"is_tax_inclusive"?: boolean,"notes"?: string | null,"order_discount_amount"?: number,"organization_id": string,"payment_status"?: string,"sale_number": string,"status"?: string,"subtotal": number,"tax_amount"?: number,"tax_name"?: string,"tax_rate"?: number,"total_amount": number,"updated_at"?: string,"void_idempotency_hash"?: string | null,"void_idempotency_key"?: string | null,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
              }
              Update: {
                "created_at"?: string,"created_by"?: string,"currency"?: string,"customer_id"?: string | null,"id"?: string,"idempotency_hash"?: string,"idempotency_key"?: string,"is_tax_inclusive"?: boolean,"notes"?: string | null,"order_discount_amount"?: number,"organization_id"?: string,"payment_status"?: string,"sale_number"?: string,"status"?: string,"subtotal"?: number,"tax_amount"?: number,"tax_name"?: string,"tax_rate"?: number,"total_amount"?: number,"updated_at"?: string,"void_idempotency_hash"?: string | null,"void_idempotency_key"?: string | null,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
              }
              Relationships: [
                {
                  foreignKeyName: "sales_organization_id_fkey"
                  columns: ["organization_id"]
                  isOneToOne: false
                  referencedRelation: "organizations"
                  referencedColumns: ["id"]
                },{
                  foreignKeyName: "fk_sales_org_customer"
                  columns: ["organization_id", "customer_id"]
                  isOneToOne: false
                  referencedRelation: "customers"
                  referencedColumns: ["organization_id", "id"]
                }
              ]
            },"sale_items": {
              Row: {
                "allocated_order_disc": number,"allocated_tax_amount": number,"created_at": string,"id": string,"line_discount_amount": number,"movement_id": string,"organization_id": string,"product_id": string,"quantity": number,"sale_id": string,"taxable_amount": number,"total_price": number,"unit_cost": number | null,"unit_price": number
              }
              ComputedFields: never
              Insert: {
                "allocated_order_disc"?: number,"allocated_tax_amount"?: number,"created_at"?: string,"id"?: string,"line_discount_amount"?: number,"movement_id": string,"organization_id": string,"product_id": string,"quantity": number,"sale_id": string,"taxable_amount": number,"total_price": number,"unit_cost"?: number | null,"unit_price": number
              }
              Update: {
                "allocated_order_disc"?: number,"allocated_tax_amount"?: number,"created_at"?: string,"id"?: string,"line_discount_amount"?: number,"movement_id"?: string,"organization_id"?: string,"product_id"?: string,"quantity"?: number,"sale_id"?: string,"taxable_amount"?: number,"total_price"?: number,"unit_cost"?: number | null,"unit_price"?: number
              }
              Relationships: [
                {
                  foreignKeyName: "fk_sale_items_org_sale"
                  columns: ["organization_id", "sale_id"]
                  isOneToOne: false
                  referencedRelation: "sales"
                  referencedColumns: ["organization_id", "id"]
                }
              ]
            },"payments": {
              Row: {
                "amount": number,"amount_tendered": number | null,"change_due": number | null,"created_at": string,"id": string,"organization_id": string,"payment_method": string,"reference_no": string | null,"sale_id": string
              }
              ComputedFields: never
              Insert: {
                "amount": number,"amount_tendered"?: number | null,"change_due"?: number | null,"created_at"?: string,"id"?: string,"organization_id": string,"payment_method": string,"reference_no"?: string | null,"sale_id": string
              }
              Update: {
                "amount"?: number,"amount_tendered"?: number | null,"change_due"?: number | null,"created_at"?: string,"id"?: string,"organization_id"?: string,"payment_method"?: string,"reference_no"?: string | null,"sale_id"?: string
              }
              Relationships: [
                {
                  foreignKeyName: "fk_payments_org_sale"
                  columns: ["organization_id", "sale_id"]
                  isOneToOne: false
                  referencedRelation: "sales"
                  referencedColumns: ["organization_id", "id"]
                }
              ]
            },"sale_returns": {
              Row: {
                "created_at": string,"created_by": string,"id": string,"idempotency_hash": string,"idempotency_key": string,"organization_id": string,"reason": string,"return_number": string,"sale_id": string,"total_refund_amount": number
              }
              ComputedFields: never
              Insert: {
                "created_at"?: string,"created_by": string,"id"?: string,"idempotency_hash": string,"idempotency_key": string,"organization_id": string,"reason": string,"return_number": string,"sale_id": string,"total_refund_amount": number
              }
              Update: {
                "created_at"?: string,"created_by"?: string,"id"?: string,"idempotency_hash"?: string,"idempotency_key"?: string,"organization_id"?: string,"reason"?: string,"return_number"?: string,"sale_id"?: string,"total_refund_amount"?: number
              }
              Relationships: [
                {
                  foreignKeyName: "fk_sale_returns_org_sale"
                  columns: ["organization_id", "sale_id"]
                  isOneToOne: false
                  referencedRelation: "sales"
                  referencedColumns: ["organization_id", "id"]
                }
              ]
            },"sale_return_items": {
              Row: {
                "created_at": string,"id": string,"movement_id": string | null,"organization_id": string,"product_id": string,"quantity": number,"refund_amount": number,"restock_to_inventory": boolean,"return_id": string,"sale_id": string,"sale_item_id": string
              }
              ComputedFields: never
              Insert: {
                "created_at"?: string,"id"?: string,"movement_id"?: string | null,"organization_id": string,"product_id": string,"quantity": number,"refund_amount": number,"restock_to_inventory": boolean,"return_id": string,"sale_id": string,"sale_item_id": string
              }
              Update: {
                "created_at"?: string,"id"?: string,"movement_id"?: string | null,"organization_id"?: string,"product_id"?: string,"quantity"?: number,"refund_amount"?: number,"restock_to_inventory"?: boolean,"return_id"?: string,"sale_id"?: string,"sale_item_id"?: string
              }
              Relationships: []
            },"refunds": {
              Row: {
                "amount": number,"confirmation_idempotency_hash": string | null,"confirmation_idempotency_key": string | null,"created_at": string,"id": string,"idempotency_hash": string | null,"idempotency_key": string | null,"obligation_refund_id": string,"organization_id": string,"parent_refund_id": string | null,"processed_by": string,"reason": string,"reference_no": string | null,"refund_method": string,"return_id": string | null,"sale_id": string,"status": string,"updated_at": string
              }
              ComputedFields: never
              Insert: {
                "amount": number,"confirmation_idempotency_hash"?: string | null,"confirmation_idempotency_key"?: string | null,"created_at"?: string,"id"?: string,"idempotency_hash"?: string | null,"idempotency_key"?: string | null,"obligation_refund_id": string,"organization_id": string,"parent_refund_id"?: string | null,"processed_by": string,"reason": string,"reference_no"?: string | null,"refund_method": string,"return_id"?: string | null,"sale_id": string,"status": string,"updated_at"?: string
              }
              Update: {
                "amount"?: number,"confirmation_idempotency_hash"?: string | null,"confirmation_idempotency_key"?: string | null,"created_at"?: string,"id"?: string,"idempotency_hash"?: string | null,"idempotency_key"?: string | null,"obligation_refund_id"?: string,"organization_id"?: string,"parent_refund_id"?: string | null,"processed_by"?: string,"reason"?: string,"reference_no"?: string | null,"refund_method"?: string,"return_id"?: string | null,"sale_id"?: string,"status"?: string,"updated_at"?: string
              }
              Relationships: []
            },
            "inventory": {
                  Row: {
                    "created_at": string,"id": string,"organization_id": string,"product_id": string,"quantity": number,"reorder_point": number | null,"reorder_quantity": number | null,"updated_at": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"organization_id": string,"product_id": string,"quantity"?: number,"reorder_point"?: number | null,"reorder_quantity"?: number | null,"updated_at"?: string,"version"?: number
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"organization_id"?: string,"product_id"?: string,"quantity"?: number,"reorder_point"?: number | null,"reorder_quantity"?: number | null,"updated_at"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "inventory_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "inventory_product_id_fkey"
      columns: ["product_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["id"]
    }
                  ]
                },"organization_audit_events": {
                  Row: {
                    "actor_id": string,"created_at": string,"event_type": string,"id": string,"metadata": NonNullable<Json>,"organization_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "actor_id": string,"created_at"?: string,"event_type": string,"id"?: string,"metadata"?: NonNullable<Json>,"organization_id": string
                  }
                  Update: {
                    "actor_id"?: string,"created_at"?: string,"event_type"?: string,"id"?: string,"metadata"?: NonNullable<Json>,"organization_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organization_audit_events_actor_id_fkey"
      columns: ["actor_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "organization_audit_events_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"organization_invitations": {
                  Row: {
                    "created_at": string,"email": string,"expires_at": string,"id": string,"invited_by": string,"organization_id": string,"role": Database["public"]['Enums']["app_role"],"status": Database["public"]['Enums']["invitation_status"],"token_hash": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"email": string,"expires_at": string,"id"?: string,"invited_by": string,"organization_id": string,"role": Database["public"]['Enums']["app_role"],"status"?: Database["public"]['Enums']["invitation_status"],"token_hash": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"email"?: string,"expires_at"?: string,"id"?: string,"invited_by"?: string,"organization_id"?: string,"role"?: Database["public"]['Enums']["app_role"],"status"?: Database["public"]['Enums']["invitation_status"],"token_hash"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organization_invitations_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"organization_memberships": {
                  Row: {
                    "created_at": string,"id": string,"organization_id": string,"role": Database["public"]['Enums']["app_role"],"status": Database["public"]['Enums']["membership_status"],"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"organization_id": string,"role"?: Database["public"]['Enums']["app_role"],"status"?: Database["public"]['Enums']["membership_status"],"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"organization_id"?: string,"role"?: Database["public"]['Enums']["app_role"],"status"?: Database["public"]['Enums']["membership_status"],"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organization_memberships_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "organization_memberships_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"organizations": {
                  Row: {
                    "address": string | null,"business_type": string,"client_mutation_id": string | null,"closed_at": string | null,"closed_by": string | null,"country": string,"created_at": string,"created_by": string,"currency": string,"email": string | null,"id": string,"is_active": boolean,"name": string,"phone": string | null,"slug": string,"tax_id": string | null,"timezone": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "address"?: string | null,"business_type": string,"client_mutation_id"?: string | null,"closed_at"?: string | null,"closed_by"?: string | null,"country": string,"created_at"?: string,"created_by": string,"currency": string,"email"?: string | null,"id"?: string,"is_active"?: boolean,"name": string,"phone"?: string | null,"slug": string,"tax_id"?: string | null,"timezone"?: string,"updated_at"?: string
                  }
                  Update: {
                    "address"?: string | null,"business_type"?: string,"client_mutation_id"?: string | null,"closed_at"?: string | null,"closed_by"?: string | null,"country"?: string,"created_at"?: string,"created_by"?: string,"currency"?: string,"email"?: string | null,"id"?: string,"is_active"?: boolean,"name"?: string,"phone"?: string | null,"slug"?: string,"tax_id"?: string | null,"timezone"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "organizations_closed_by_fkey"
      columns: ["closed_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "organizations_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"permissions": {
                  Row: {
                    "category": string,"created_at": string,"description": string,"id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "category": string,"created_at"?: string,"description": string,"id": string
                  }
                  Update: {
                    "category"?: string,"created_at"?: string,"description"?: string,"id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"product_categories": {
                  Row: {
                    "archived_at": string | null,"archived_by": string | null,"created_at": string,"created_by": string,"description": string | null,"id": string,"name": string,"organization_id": string,"status": string,"updated_at": string,"updated_by": string
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by": string,"description"?: string | null,"id"?: string,"name": string,"organization_id": string,"status"?: string,"updated_at"?: string,"updated_by": string
                  }
                  Update: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"created_at"?: string,"created_by"?: string,"description"?: string | null,"id"?: string,"name"?: string,"organization_id"?: string,"status"?: string,"updated_at"?: string,"updated_by"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "product_categories_archived_by_fkey"
      columns: ["archived_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "product_categories_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "product_categories_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "product_categories_updated_by_fkey"
      columns: ["updated_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"product_costs": {
                  Row: {
                    "cost_price": number,"created_at": string,"organization_id": string,"product_id": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "cost_price": number,"created_at"?: string,"organization_id": string,"product_id": string,"updated_at"?: string
                  }
                  Update: {
                    "cost_price"?: number,"created_at"?: string,"organization_id"?: string,"product_id"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_product_costs_org"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "fk_product_costs_org_product"
      columns: ["organization_id","product_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["organization_id","id"]
    }
                  ]
                },"products": {
                  Row: {
                    "archived_at": string | null,"archived_by": string | null,"barcode": string | null,"category_id": string | null,"created_at": string,"created_by": string,"description": string | null,"id": string,"image_url": string | null,"name": string,"organization_id": string,"selling_price": number,"sku": string,"status": string,"unit_of_measure": string,"updated_at": string,"updated_by": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"barcode"?: string | null,"category_id"?: string | null,"created_at"?: string,"created_by": string,"description"?: string | null,"id"?: string,"image_url"?: string | null,"name": string,"organization_id": string,"selling_price"?: number,"sku": string,"status"?: string,"unit_of_measure"?: string,"updated_at"?: string,"updated_by": string,"version"?: number
                  }
                  Update: {
                    "archived_at"?: string | null,"archived_by"?: string | null,"barcode"?: string | null,"category_id"?: string | null,"created_at"?: string,"created_by"?: string,"description"?: string | null,"id"?: string,"image_url"?: string | null,"name"?: string,"organization_id"?: string,"selling_price"?: number,"sku"?: string,"status"?: string,"unit_of_measure"?: string,"updated_at"?: string,"updated_by"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_products_org_category"
      columns: ["organization_id","category_id"]
isOneToOne: false
      referencedRelation: "product_categories"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "products_archived_by_fkey"
      columns: ["archived_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "products_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "products_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "products_updated_by_fkey"
      columns: ["updated_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"profiles": {
                  Row: {
                    "created_at": string,"first_name": string,"id": string,"last_name": string,"phone": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"first_name": string,"id": string,"last_name": string,"phone"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"first_name"?: string,"id"?: string,"last_name"?: string,"phone"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"recovery_grants": {
                  Row: {
                    "consumed_at": string | null,"created_at": string,"expires_at": string,"id": string,"nonce_hash": string,"session_id": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "consumed_at"?: string | null,"created_at"?: string,"expires_at": string,"id"?: string,"nonce_hash": string,"session_id": string,"user_id": string
                  }
                  Update: {
                    "consumed_at"?: string | null,"created_at"?: string,"expires_at"?: string,"id"?: string,"nonce_hash"?: string,"session_id"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"role_permissions": {
                  Row: {
                    "created_at": string,"permission_id": string,"role": Database["public"]['Enums']["app_role"]
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"permission_id": string,"role": Database["public"]['Enums']["app_role"]
                  }
                  Update: {
                    "created_at"?: string,"permission_id"?: string,"role"?: Database["public"]['Enums']["app_role"]
                  }
                  Relationships: [
                    {
      foreignKeyName: "role_permissions_permission_id_fkey"
      columns: ["permission_id"]
isOneToOne: false
      referencedRelation: "permissions"
      referencedColumns: ["id"]
    }
                  ]
                },"stock_movement_costs": {
                  Row: {
                    "created_at": string,"currency": string,"movement_id": string,"organization_id": string,"unit_cost": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"currency": string,"movement_id": string,"organization_id": string,"unit_cost": number
                  }
                  Update: {
                    "created_at"?: string,"currency"?: string,"movement_id"?: string,"organization_id"?: string,"unit_cost"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "stock_movement_costs_movement_id_fkey"
      columns: ["movement_id"]
isOneToOne: true
      referencedRelation: "stock_movements"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "stock_movement_costs_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"stock_movements": {
                  Row: {
                    "created_at": string,"created_by": string,"id": string,"idempotency_key": string | null,"idempotency_payload_hash": string | null,"inventory_id": string,"movement_type": string,"organization_id": string,"product_id": string,"quantity_after": number,"quantity_before": number,"quantity_delta": number,"reason": string,"reference_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"id"?: string,"idempotency_key"?: string | null,"idempotency_payload_hash"?: string | null,"inventory_id": string,"movement_type": string,"organization_id": string,"product_id": string,"quantity_after": number,"quantity_before": number,"quantity_delta": number,"reason": string,"reference_id"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"id"?: string,"idempotency_key"?: string | null,"idempotency_payload_hash"?: string | null,"inventory_id"?: string,"movement_type"?: string,"organization_id"?: string,"product_id"?: string,"quantity_after"?: number,"quantity_before"?: number,"quantity_delta"?: number,"reason"?: string,"reference_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_movements_inventory_composite"
      columns: ["organization_id","inventory_id","product_id"]
isOneToOne: false
      referencedRelation: "inventory"
      referencedColumns: ["organization_id","id","product_id"]
    },{
      foreignKeyName: "fk_movements_org_product"
      columns: ["organization_id","product_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "stock_movements_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "stock_movements_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },"zero_delta_stocktakes": {
                  Row: {
                    "created_at": string,"created_by": string,"id": string,"idempotency_key": string,"idempotency_payload_hash": string,"organization_id": string,"product_id": string,"target_physical_count": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"id"?: string,"idempotency_key": string,"idempotency_payload_hash": string,"organization_id": string,"product_id": string,"target_physical_count": number
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"id"?: string,"idempotency_key"?: string,"idempotency_payload_hash"?: string,"organization_id"?: string,"product_id"?: string,"target_physical_count"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "zero_delta_stocktakes_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "zero_delta_stocktakes_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "zero_delta_stocktakes_product_id_fkey"
      columns: ["product_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["id"]
    }
                  ]
                },
                "expense_attachments": {
                  Row: {
                    "created_at": string,"deletion_requested_at": string | null,"expense_id": string,"file_name": string,"file_size": number,"id": string,"mime_type": string,"organization_id": string,"storage_path": string,"uploaded_by": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"deletion_requested_at"?: string | null,"expense_id": string,"file_name": string,"file_size": number,"id"?: string,"mime_type": string,"organization_id": string,"storage_path": string,"uploaded_by": string
                  }
                  Update: {
                    "created_at"?: string,"deletion_requested_at"?: string | null,"expense_id"?: string,"file_name"?: string,"file_size"?: number,"id"?: string,"mime_type"?: string,"organization_id"?: string,"storage_path"?: string,"uploaded_by"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "expense_attachments_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expense_attachments_uploaded_by_fkey"
      columns: ["uploaded_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "fk_expense_attachments_org_expense"
      columns: ["organization_id","expense_id"]
isOneToOne: false
      referencedRelation: "expenses"
      referencedColumns: ["organization_id","id"]
    }
                  ]
                },
                "expense_categories": {
                  Row: {
                    "created_at": string,"created_by": string,"description": string | null,"id": string,"is_system_default": boolean,"name": string,"organization_id": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by": string,"description"?: string | null,"id"?: string,"is_system_default"?: boolean,"name": string,"organization_id": string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string,"description"?: string | null,"id"?: string,"is_system_default"?: boolean,"name"?: string,"organization_id"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "expense_categories_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expense_categories_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },
                "expenses": {
                  Row: {
                    "category_id": string,"correct_idempotency_hash": string | null,"correct_idempotency_key": string | null,"corrected_by_expense_id": string | null,"correction_reason": string | null,"created_at": string,"created_by": string,"currency": string,"description": string | null,"expense_date": string,"expense_number": string,"id": string,"idempotency_hash": string,"idempotency_key": string,"lifecycle_status": string,"net_amount": number,"organization_id": string,"paid_at": string | null,"paid_by": string | null,"pay_idempotency_hash": string | null,"pay_idempotency_key": string | null,"payee_name": string | null,"payment_date": string | null,"payment_method": string | null,"payment_status": string,"reference_no": string | null,"supersedes_expense_id": string | null,"tax_amount": number,"title": string,"total_amount": number,"updated_at": string,"updated_by": string | null,"void_idempotency_hash": string | null,"void_idempotency_key": string | null,"void_reason": string | null,"voided_at": string | null,"voided_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "category_id": string,"correct_idempotency_hash"?: string | null,"correct_idempotency_key"?: string | null,"corrected_by_expense_id"?: string | null,"correction_reason"?: string | null,"created_at"?: string,"created_by": string,"currency": string,"description"?: string | null,"expense_date": string,"expense_number": string,"id"?: string,"idempotency_hash": string,"idempotency_key": string,"lifecycle_status"?: string,"net_amount": number,"organization_id": string,"paid_at"?: string | null,"paid_by"?: string | null,"pay_idempotency_hash"?: string | null,"pay_idempotency_key"?: string | null,"payee_name"?: string | null,"payment_date"?: string | null,"payment_method"?: string | null,"payment_status": string,"reference_no"?: string | null,"supersedes_expense_id"?: string | null,"tax_amount"?: number,"title": string,"total_amount": number,"updated_at"?: string,"updated_by"?: string | null,"void_idempotency_hash"?: string | null,"void_idempotency_key"?: string | null,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
                  }
                  Update: {
                    "category_id"?: string,"correct_idempotency_hash"?: string | null,"correct_idempotency_key"?: string | null,"corrected_by_expense_id"?: string | null,"correction_reason"?: string | null,"created_at"?: string,"created_by"?: string,"currency"?: string,"description"?: string | null,"expense_date"?: string,"expense_number"?: string,"id"?: string,"idempotency_hash"?: string,"idempotency_key"?: string,"lifecycle_status"?: string,"net_amount"?: number,"organization_id"?: string,"paid_at"?: string | null,"paid_by"?: string | null,"pay_idempotency_hash"?: string | null,"pay_idempotency_key"?: string | null,"payee_name"?: string | null,"payment_date"?: string | null,"payment_method"?: string | null,"payment_status"?: string,"reference_no"?: string | null,"supersedes_expense_id"?: string | null,"tax_amount"?: number,"title"?: string,"total_amount"?: number,"updated_at"?: string,"updated_by"?: string | null,"void_idempotency_hash"?: string | null,"void_idempotency_key"?: string | null,"void_reason"?: string | null,"voided_at"?: string | null,"voided_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "expenses_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expenses_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expenses_paid_by_fkey"
      columns: ["paid_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expenses_updated_by_fkey"
      columns: ["updated_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "expenses_voided_by_fkey"
      columns: ["voided_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "fk_expenses_org_category"
      columns: ["organization_id","category_id"]
isOneToOne: false
      referencedRelation: "expense_categories"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "fk_expenses_org_corrected_by"
      columns: ["organization_id","corrected_by_expense_id"]
isOneToOne: false
      referencedRelation: "expenses"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "fk_expenses_org_supersedes"
      columns: ["organization_id","supersedes_expense_id"]
isOneToOne: false
      referencedRelation: "expenses"
      referencedColumns: ["organization_id","id"]
    }
                  ]
                },
                "financial_sequences": {
                  Row: {
                    "created_at": string,"date_key": string,"last_number": number,"organization_id": string,"sequence_type": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"date_key": string,"last_number"?: number,"organization_id": string,"sequence_type": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"date_key"?: string,"last_number"?: number,"organization_id"?: string,"sequence_type"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "financial_sequences_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },
                "invoice_items": {
                  Row: {
                    "allocated_invoice_disc": number,"allocated_tax_amount": number,"created_at": string,"description": string,"id": string,"invoice_id": string,"is_taxable": boolean,"line_discount_amount": number,"organization_id": string,"product_id": string | null,"quantity": number,"sku_snapshot": string | null,"sort_order": number,"taxable_amount": number,"total_price": number,"unit_of_measure_snapshot": string | null,"unit_price": number
                  }
                  ComputedFields: never
                  Insert: {
                    "allocated_invoice_disc"?: number,"allocated_tax_amount"?: number,"created_at"?: string,"description": string,"id"?: string,"invoice_id": string,"is_taxable"?: boolean,"line_discount_amount"?: number,"organization_id": string,"product_id"?: string | null,"quantity": number,"sku_snapshot"?: string | null,"sort_order": number,"taxable_amount"?: number,"total_price": number,"unit_of_measure_snapshot"?: string | null,"unit_price": number
                  }
                  Update: {
                    "allocated_invoice_disc"?: number,"allocated_tax_amount"?: number,"created_at"?: string,"description"?: string,"id"?: string,"invoice_id"?: string,"is_taxable"?: boolean,"line_discount_amount"?: number,"organization_id"?: string,"product_id"?: string | null,"quantity"?: number,"sku_snapshot"?: string | null,"sort_order"?: number,"taxable_amount"?: number,"total_price"?: number,"unit_of_measure_snapshot"?: string | null,"unit_price"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_invoice_items_org_invoice"
      columns: ["organization_id","invoice_id"]
isOneToOne: false
      referencedRelation: "invoices"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "fk_invoice_items_org_product"
      columns: ["organization_id","product_id"]
isOneToOne: false
      referencedRelation: "products"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "invoice_items_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    }
                  ]
                },
                "invoice_payments": {
                  Row: {
                    "amount": number,"balance_after_payment": number,"created_at": string,"created_by": string,"id": string,"idempotency_hash": string,"idempotency_key": string,"invoice_id": string,"notes": string | null,"organization_id": string,"payment_date": string,"payment_method": string,"payment_number": string,"reference_no": string | null,"reversal_idempotency_hash": string | null,"reversal_idempotency_key": string | null,"reversal_reason": string | null,"reversed_at": string | null,"reversed_by": string | null,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "amount": number,"balance_after_payment": number,"created_at"?: string,"created_by": string,"id"?: string,"idempotency_hash": string,"idempotency_key": string,"invoice_id": string,"notes"?: string | null,"organization_id": string,"payment_date": string,"payment_method": string,"payment_number": string,"reference_no"?: string | null,"reversal_idempotency_hash"?: string | null,"reversal_idempotency_key"?: string | null,"reversal_reason"?: string | null,"reversed_at"?: string | null,"reversed_by"?: string | null,"status"?: string
                  }
                  Update: {
                    "amount"?: number,"balance_after_payment"?: number,"created_at"?: string,"created_by"?: string,"id"?: string,"idempotency_hash"?: string,"idempotency_key"?: string,"invoice_id"?: string,"notes"?: string | null,"organization_id"?: string,"payment_date"?: string,"payment_method"?: string,"payment_number"?: string,"reference_no"?: string | null,"reversal_idempotency_hash"?: string | null,"reversal_idempotency_key"?: string | null,"reversal_reason"?: string | null,"reversed_at"?: string | null,"reversed_by"?: string | null,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_invoice_payments_org_invoice"
      columns: ["organization_id","invoice_id"]
isOneToOne: false
      referencedRelation: "invoices"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "invoice_payments_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoice_payments_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoice_payments_reversed_by_fkey"
      columns: ["reversed_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },
                "invoices": {
                  Row: {
                    "cancel_idempotency_hash": string | null,"cancel_idempotency_key": string | null,"cancellation_reason": string | null,"cancelled_at": string | null,"cancelled_by": string | null,"created_at": string,"created_by": string,"currency": string,"customer_email_snapshot": string | null,"customer_id": string,"customer_name_snapshot": string,"customer_phone_snapshot": string | null,"draft_idempotency_hash": string,"draft_idempotency_key": string,"due_date": string,"id": string,"invoice_discount_amount": number,"invoice_number": string | null,"is_tax_exempt": boolean,"is_tax_inclusive": boolean,"issue_date": string,"issue_idempotency_hash": string | null,"issue_idempotency_key": string | null,"issued_at": string | null,"issued_by": string | null,"notes": string | null,"organization_id": string,"outstanding_balance": number,"paid_amount": number,"paid_at": string | null,"payment_instructions": string | null,"status": string,"subtotal": number,"tax_amount": number,"tax_name": string,"tax_rate": number,"taxable_amount": number,"total_amount": number,"updated_at": string,"updated_by": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cancel_idempotency_hash"?: string | null,"cancel_idempotency_key"?: string | null,"cancellation_reason"?: string | null,"cancelled_at"?: string | null,"cancelled_by"?: string | null,"created_at"?: string,"created_by": string,"currency": string,"customer_email_snapshot"?: string | null,"customer_id": string,"customer_name_snapshot": string,"customer_phone_snapshot"?: string | null,"draft_idempotency_hash": string,"draft_idempotency_key": string,"due_date": string,"id"?: string,"invoice_discount_amount"?: number,"invoice_number"?: string | null,"is_tax_exempt"?: boolean,"is_tax_inclusive"?: boolean,"issue_date": string,"issue_idempotency_hash"?: string | null,"issue_idempotency_key"?: string | null,"issued_at"?: string | null,"issued_by"?: string | null,"notes"?: string | null,"organization_id": string,"outstanding_balance"?: number,"paid_amount"?: number,"paid_at"?: string | null,"payment_instructions"?: string | null,"status"?: string,"subtotal"?: number,"tax_amount"?: number,"tax_name"?: string,"tax_rate"?: number,"taxable_amount"?: number,"total_amount"?: number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Update: {
                    "cancel_idempotency_hash"?: string | null,"cancel_idempotency_key"?: string | null,"cancellation_reason"?: string | null,"cancelled_at"?: string | null,"cancelled_by"?: string | null,"created_at"?: string,"created_by"?: string,"currency"?: string,"customer_email_snapshot"?: string | null,"customer_id"?: string,"customer_name_snapshot"?: string,"customer_phone_snapshot"?: string | null,"draft_idempotency_hash"?: string,"draft_idempotency_key"?: string,"due_date"?: string,"id"?: string,"invoice_discount_amount"?: number,"invoice_number"?: string | null,"is_tax_exempt"?: boolean,"is_tax_inclusive"?: boolean,"issue_date"?: string,"issue_idempotency_hash"?: string | null,"issue_idempotency_key"?: string | null,"issued_at"?: string | null,"issued_by"?: string | null,"notes"?: string | null,"organization_id"?: string,"outstanding_balance"?: number,"paid_amount"?: number,"paid_at"?: string | null,"payment_instructions"?: string | null,"status"?: string,"subtotal"?: number,"tax_amount"?: number,"tax_name"?: string,"tax_rate"?: number,"taxable_amount"?: number,"total_amount"?: number,"updated_at"?: string,"updated_by"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "fk_invoices_org_customer"
      columns: ["organization_id","customer_id"]
isOneToOne: false
      referencedRelation: "customers"
      referencedColumns: ["organization_id","id"]
    },{
      foreignKeyName: "invoices_cancelled_by_fkey"
      columns: ["cancelled_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoices_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoices_issued_by_fkey"
      columns: ["issued_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoices_organization_id_fkey"
      columns: ["organization_id"]
isOneToOne: false
      referencedRelation: "organizations"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invoices_updated_by_fkey"
      columns: ["updated_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                }
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "archive_customer":
{ Args: { "p_customer_id": string,"p_org_id": string }; Returns: Json
                           },
"close_cashier_shift":
{ Args: { "p_actual_cash_counted": number,"p_cashier_id": string,"p_notes"?: string | null,"p_org_id": string }; Returns: Json
                           },
"create_customer":
{ Args: { "p_email"?: string | null,"p_name": string,"p_notes"?: string | null,"p_org_id": string,"p_phone"?: string | null }; Returns: Json
                           },
"execute_sale":
{ Args: { "p_customer_id"?: string | null,"p_idempotency_key": string,"p_items": Json,"p_notes"?: string | null,"p_order_discount_amount"?: number,"p_org_id": string,"p_payments": Json }; Returns: Json
                           },
"execute_sale_return":
{ Args: { "p_idempotency_key": string,"p_org_id": string,"p_reason": string,"p_reference_no"?: string | null,"p_refund_method": string,"p_return_items": Json,"p_sale_id": string }; Returns: Json
                           },
"get_cashier_summary":
{ Args: { "p_cashier_id"?: string,"p_end_time"?: string,"p_org_id": string,"p_start_time"?: string }; Returns: Json
                           },
"get_next_receipt_number":
{ Args: { "p_org_id": string,"p_sequence_type": string }; Returns: string
                           },
"get_next_return_number":
{ Args: { "p_org_id": string }; Returns: string
                           },
"get_next_sale_number":
{ Args: { "p_org_id": string }; Returns: string
                           },
"get_sale_detail":
{ Args: { "p_org_id": string, "p_sale_id": string }; Returns: Json
                           },
"update_tax_settings":
{ Args: { "p_default_tax_rate": number, "p_is_tax_inclusive": boolean, "p_org_id": string, "p_tax_name": string }; Returns: Json
                           },
"update_customer":
{ Args: { "p_customer_id": string,"p_email"?: string | null,"p_name": string,"p_notes"?: string | null,"p_org_id": string,"p_phone"?: string | null }; Returns: Json
                           },
"void_sale":
{ Args: { "p_idempotency_key": string,"p_org_id": string,"p_reversal_references"?: Json | null,"p_sale_id": string,"p_void_reason": string }; Returns: Json
                           },
"confirm_refund_reimbursement":
{ Args: { "p_external_reference": string, "p_idempotency_key": string, "p_org_id": string, "p_refund_id": string }; Returns: Json
                           },
"record_refund_failure":
{ Args: { "p_failure_reason": string, "p_org_id": string, "p_refund_id": string }; Returns: Json
                           },
"issue_replacement_refund":
{ Args: { "p_failed_refund_id": string, "p_idempotency_key": string, "p_notes"?: string | null, "p_org_id": string, "p_reference_no"?: string | null, "p_refund_method": string }; Returns: Json
                           },
            "_execute_inventory_mutation_core":
{ Args: { "p_created_by": string,"p_expected_version"?: number,"p_idempotency_key": string,"p_idempotency_payload_hash": string,"p_movement_type": string,"p_org_id": string,"p_product_id": string,"p_quantity_delta": number,"p_reason": string,"p_reference_id": string }; Returns: Json
                           },
"accept_organization_invitation":
{ Args: { "p_token_hash": string }; Returns: Json
                           },
"archive_product":
{ Args: { "p_expected_version": number,"p_org_id": string,"p_product_id": string }; Returns: Json
                           },
"archive_product_category":
{ Args: { "p_category_id": string,"p_org_id": string }; Returns: Json
                           },
"check_user_permission":
{ Args: { "p_org_id": string,"p_permission": string,"p_user_id": string }; Returns: boolean
                           },
"consume_recovery_grant":
{ Args: { "p_nonce_hash": string,"p_user_id"?: string }; Returns: boolean
                           },
"create_organization_invitation":
{ Args: { "p_email": string,"p_expires_at": string,"p_org_id": string,"p_role": Database["public"]['Enums']["app_role"],"p_token_hash": string }; Returns: Json
                           },
"create_organization_with_owner":
{ Args: { "p_address"?: string,"p_business_type": string,"p_client_mutation_id": string,"p_country": string,"p_currency": string,"p_email"?: string,"p_name": string,"p_phone"?: string,"p_slug": string,"p_tax_id"?: string,"p_timezone": string }; Returns: Json
                           },
"create_product":
{ Args: { "p_barcode"?: string,"p_category_id"?: string,"p_cost_price"?: number,"p_description"?: string,"p_image_url"?: string,"p_name": string,"p_org_id": string,"p_selling_price": number,"p_sku": string,"p_status"?: string,"p_unit_of_measure"?: string }; Returns: Json
                           },
"create_product_category":
{ Args: { "p_description"?: string,"p_name": string,"p_org_id": string }; Returns: Json
                           },
"create_recovery_grant":
{ Args: { "p_expires_at": string,"p_nonce_hash": string,"p_session_id": string,"p_user_id"?: string }; Returns: string
                           },
"decline_organization_invitation":
{ Args: { "p_token_hash": string }; Returns: Json
                           },
"execute_stock_movement":
{ Args: { "p_expected_version"?: number,"p_idempotency_key"?: string,"p_movement_type": string,"p_org_id": string,"p_product_id": string,"p_quantity": number,"p_quantity_semantics"?: string,"p_reason": string,"p_reference_id"?: string }; Returns: Json
                           },
"get_currency_exponent":
{ Args: { "p_currency": string }; Returns: number
                           },
"get_organization_employees":
{ Args: { "p_org_id": string }; Returns: {
              "email": string,"first_name": string,"joined_at": string,"last_name": string,"membership_id": string,"phone": string,"role": Database["public"]['Enums']["app_role"],"status": Database["public"]['Enums']["membership_status"],"user_id": string
            }[]
                           },
"get_user_organization_ids":
{ Args: Record<PropertyKey, never>; Returns: string[]
                           },
"is_email_verified":
{ Args: Record<PropertyKey, never>; Returns: boolean
                           },
"is_org_member":
{ Args: { "p_org_id": string,"p_roles"?: (Database["public"]['Enums']["app_role"])[] }; Returns: boolean
                           },
"resend_organization_invitation":
{ Args: { "p_invitation_id": string,"p_new_expires_at": string,"p_new_token_hash": string }; Returns: Json
                           },
"restore_product":
{ Args: { "p_expected_version": number,"p_org_id": string,"p_product_id": string }; Returns: Json
                           },
"restore_product_category":
{ Args: { "p_category_id": string,"p_org_id": string }; Returns: Json
                           },
"revoke_organization_invitation":
{ Args: { "p_invitation_id": string }; Returns: Json
                           },
"show_limit":
{ Args: Record<PropertyKey, never>; Returns: number
                           },
"show_trgm":
{ Args: { "": string }; Returns: (string)[]
                           },
"toggle_product_status":
{ Args: { "p_expected_version": number,"p_new_status": string,"p_org_id": string,"p_product_id": string }; Returns: Json
                           },
"update_inventory_thresholds":
{ Args: { "p_expected_version"?: number,"p_org_id": string,"p_product_id": string,"p_reorder_point": number,"p_reorder_quantity": number }; Returns: Json
                           },
"update_organization_member_role":
{ Args: { "p_new_role": Database["public"]['Enums']["app_role"],"p_org_id": string,"p_target_membership_id": string }; Returns: Json
                           },
"update_organization_member_status":
{ Args: { "p_new_status": Database["public"]['Enums']["membership_status"],"p_org_id": string,"p_target_membership_id": string }; Returns: Json
                           },
"update_product":
{ Args: { "p_barcode"?: string,"p_category_id"?: string,"p_cost_operation"?: string,"p_cost_price"?: number,"p_description"?: string,"p_expected_version": number,"p_image_url"?: string,"p_name": string,"p_org_id": string,"p_product_id": string,"p_selling_price": number,"p_sku": string,"p_unit_of_measure"?: string }; Returns: Json
                           },
"update_product_category":
{ Args: { "p_category_id": string,"p_description"?: string,"p_name": string,"p_org_id": string }; Returns: Json
                           },
"validate_invitation_token":
{ Args: { "p_token_hash": string }; Returns: Json
                           },
"verify_recovery_grant":
{ Args: { "p_nonce_hash": string,"p_user_id"?: string }; Returns: boolean
                           },
            // Feature 006: Invoices & Expenses P0 RPCs
"abort_expense_attachment_delete":
{ Args: { "p_attachment_id": string,"p_org_id": string }; Returns: Json
                           },
"archive_expense_category":
{ Args: { "p_category_id": string,"p_org_id": string }; Returns: Json
                           },
"begin_expense_attachment_delete":
{ Args: { "p_attachment_id": string,"p_org_id": string }; Returns: Json
                           },
"cancel_invoice":
{ Args: { "p_idempotency_key": string,"p_invoice_id": string,"p_org_id": string,"p_reason": string }; Returns: Json
                           },
"complete_expense_attachment_upload_cleanup":
{ Args: { "p_intent_id": string,"p_org_id": string }; Returns: Json
                           },
"confirm_expense_attachment_uploaded":
{ Args: { "p_intent_id": string,"p_org_id": string }; Returns: Json
                           },
"correct_paid_expense":
{ Args: { "p_category_id": string,"p_description": string | null,"p_expense_date": string,"p_expense_id": string,"p_idempotency_key": string,"p_net_amount": number,"p_org_id": string,"p_payee_name": string | null,"p_payment_date": string,"p_payment_method": string,"p_reason": string,"p_reference_no": string | null,"p_tax_amount": number,"p_title": string }; Returns: Json
                           },
"create_expense":
{ Args: { "p_category_id": string,"p_description": string | null,"p_expense_date": string,"p_idempotency_key": string,"p_net_amount": number,"p_org_id": string,"p_payee_name": string | null,"p_payment_date": string | null,"p_payment_method": string | null,"p_payment_status": string,"p_reference_no": string | null,"p_tax_amount": number,"p_title": string }; Returns: Json
                           },
"create_expense_attachment_upload_intent":
{ Args: { "p_expense_id": string,"p_file_name": string,"p_file_size": number,"p_mime_type": string,"p_org_id": string,"p_storage_path": string }; Returns: Json
                           },
"create_expense_category":
{ Args: { "p_description"?: string | null,"p_name": string,"p_org_id": string }; Returns: Json
                           },
"create_invoice":
{ Args: { "p_customer_id": string,"p_due_date": string,"p_idempotency_key": string,"p_invoice_discount_amount": number,"p_is_tax_exempt": boolean,"p_issue_date": string,"p_items": Json,"p_notes": string | null,"p_org_id": string,"p_payment_instructions": string | null }; Returns: Json
                           },
"delete_draft_invoice":
{ Args: { "p_invoice_id": string,"p_org_id": string }; Returns: Json
                           },
"delete_expense_attachment":
{ Args: { "p_attachment_id": string,"p_org_id": string }; Returns: Json
                           },
"finalize_expense_attachment_delete":
{ Args: { "p_attachment_id": string,"p_org_id": string }; Returns: Json
                           },
"get_expense_recoverable_upload_intents":
{ Args: { "p_expense_id": string,"p_org_id": string }; Returns: Json
                           },
"get_invoice_detail":
{ Args: { "p_invoice_id": string,"p_org_id": string }; Returns: Json
                           },
"get_invoices_expenses_summary":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_tenant_context_payload":
{ Args: { "p_slug": string }; Returns: Json
                           },
"issue_invoice":
{ Args: { "p_idempotency_key": string,"p_invoice_id": string,"p_org_id": string }; Returns: Json
                           },
"mark_expense_paid":
{ Args: { "p_expense_id": string,"p_idempotency_key": string,"p_org_id": string,"p_payment_date": string,"p_payment_method": string,"p_reference_no": string | null }; Returns: Json
                           },
"purge_expired_expense_upload_intents":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"record_invoice_payment":
{ Args: { "p_amount": number,"p_idempotency_key": string,"p_invoice_id": string,"p_notes": string | null,"p_org_id": string,"p_payment_date": string,"p_payment_method": string,"p_reference_no": string | null }; Returns: Json
                           },
"register_expense_attachment":
{ Args: { "p_expense_id": string,"p_file_name": string,"p_file_size": number,"p_mime_type": string,"p_org_id": string,"p_storage_path": string }; Returns: Json
                           },
"register_expense_attachment_with_intent":
{ Args: { "p_expense_id": string,"p_file_name": string,"p_file_size": number,"p_intent_id": string,"p_mime_type": string,"p_org_id": string,"p_storage_path": string }; Returns: Json
                           },
"resolve_expense_attachment_upload_intent":
{ Args: { "p_intent_id": string,"p_org_id": string,"p_resolution_mode"?: string }; Returns: Json
                           },
"reverse_invoice_payment":
{ Args: { "p_idempotency_key": string,"p_org_id": string,"p_payment_id": string,"p_reason": string }; Returns: Json
                           },
"seed_default_expense_categories":
{ Args: { "p_org_id": string }; Returns: Json
                           },
"update_expense":
{ Args: { "p_category_id": string,"p_description": string | null,"p_expense_date": string,"p_expense_id": string,"p_net_amount": number,"p_org_id": string,"p_payee_name": string | null,"p_tax_amount": number,"p_title": string }; Returns: Json
                           },
"update_expense_category":
{ Args: { "p_category_id": string,"p_description"?: string | null,"p_name": string,"p_org_id": string }; Returns: Json
                           },
"update_invoice":
{ Args: { "p_customer_id": string,"p_due_date": string,"p_invoice_discount_amount": number,"p_invoice_id": string,"p_is_tax_exempt": boolean,"p_issue_date": string,"p_items": Json,"p_notes": string | null,"p_org_id": string,"p_payment_instructions": string | null }; Returns: Json
                           },
"void_expense":
{ Args: { "p_expense_id": string,"p_idempotency_key": string,"p_org_id": string,"p_reason": string }; Returns: Json
                           },
"get_dashboard_overview":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_dashboard_pos_card_group":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_dashboard_pos_sales_card_group":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_dashboard_pos_prof_card_group":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_dashboard_financial_card_group":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_dashboard_operations_card_group":
{ Args: { "p_from_date": string,"p_org_id": string,"p_to_date": string }; Returns: Json
                           },
"get_sales_analytics_report":
{ Args: { "p_filters"?: Json,"p_from_date": string,"p_granularity"?: string,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_revenue_receivables_report":
{ Args: { "p_from_date": string,"p_granularity"?: string,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_expense_analytics_report":
{ Args: { "p_filters"?: Json,"p_from_date": string,"p_granularity"?: string,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_pos_profitability_report":
{ Args: { "p_filters"?: Json,"p_from_date": string,"p_granularity"?: string,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_inventory_analytics_report":
{ Args: { "p_filters"?: Json,"p_from_date": string,"p_granularity"?: string,"p_include_archived"?: boolean,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_customer_analytics_report":
{ Args: { "p_from_date": string,"p_org_id": string,"p_page"?: number,"p_page_size"?: number,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"get_report_export_rows":
{ Args: { "p_filters"?: Json,"p_from_date": string,"p_org_id": string,"p_report_key": string,"p_sort_by"?: string,"p_sort_dir"?: string,"p_to_date": string }; Returns: Json
                           },
"log_report_export":
{ Args: { "p_filters"?: Json,"p_format": string,"p_from_date": string,"p_org_id": string,"p_report_key": string,"p_row_count": number,"p_to_date": string }; Returns: string
                           }
          }
          Enums: {
            "app_role": "owner"|"admin"|"manager"|"cashier","invitation_status": "pending"|"accepted"|"declined"|"revoked"|"expired","membership_status": "active"|"suspended"|"revoked"
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "graphql_public": {
          Enums: {
            
          }
        },"public": {
          Enums: {
            "app_role": ["owner", "admin", "manager", "cashier"],"invitation_status": ["pending", "accepted", "declined", "revoked", "expired"],"membership_status": ["active", "suspended", "revoked"]
          }
        }
} as const
