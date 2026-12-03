export interface UserProfile {
  id: string;
  full_name: string;
  email: string;
  mobile_number: string;
  avatar_url: string;
  role: 'attendee' | 'host' | 'admin';
  host_status: 'none' | 'pending' | 'approved' | 'rejected';
  business_name: string;
  is_suspended: number;
  created_at: string;
}

export interface TicketType {
  id: string;
  event_id: string;
  name: string;
  price_lsl: number;
  quantity_total: number;
  sales_end_at: string;
  sold_count: number;
  reserved_count: number;
  remaining: number;
}

export interface EventComment {
  id: string;
  user_id: string;
  text: string;
  status: 'visible' | 'hidden';
  created_at: string;
  author_name: string;
  author_role: string;
}

export interface EventItem {
  id: string;
  event_code: string;
  host_id: string;
  host_name: string;
  host_business_name?: string;
  host_verified: boolean;
  title: string;
  description: string;
  category: string;
  venue_name: string;
  town: string;
  maps_url: string;
  poster_url: string;
  starts_at: string;
  ends_at: string;
  status: 'draft' | 'pending_review' | 'live' | 'ended' | 'cancelled' | 'rejected';
  reentry_allowed: boolean;
  refund_policy: string;
  is_boosted?: boolean;
  is_boosted_until?: string | null;
  manual_payment_enabled: boolean;
  listing_fee_waived?: number;
  listing_fee_paid?: number;
  rejection_reason?: string;
  lowest_price_lsl: number;
  remaining_total: number;
  like_count: number;
  going_count: number;
  comment_count: number;
  viewer_liked: boolean;
  viewer_going: boolean;
  ticket_types: TicketType[];
  comments?: EventComment[];
}

export interface TicketItem {
  id: string;
  order_id: string;
  event_id: string;
  ticket_type_id: string;
  ticket_type_name: string;
  price_lsl: number;
  holder_name: string;
  reference_code: string;
  token_hash: string;
  qr_token: string;
  status: 'valid' | 'checked_in' | 'void' | 'refunded';
  checked_in_at: string | null;
  checked_in_gate: string | null;
  created_at: string;
  event_title: string;
  starts_at: string;
  ends_at: string;
  venue_name: string;
  town: string;
  poster_url: string;
  reentry_allowed: number;
  event_status: string;
}

export interface OrderItem {
  id: string;
  order_ref: string;
  buyer_id: string;
  event_id: string;
  order_kind: 'ticket' | 'listing_fee' | 'boost_fee';
  subtotal: number;
  service_fee: number;
  total: number;
  provider: string;
  provider_reference: string;
  status: 'pending' | 'paid' | 'failed' | 'needs_review' | 'refunded' | 'pending_manual';
  mobile_number: string;
  items_json: string;
  manual_tx_ref?: string;
  created_at: string;
  paid_at: string | null;
  event_title?: string;
  event_starts_at?: string;
  event_venue?: string;
}

export interface NotificationItem {
  id: string;
  user_id: string;
  type: string;
  message: string;
  link: string;
  read_at: string | null;
  created_at: string;
}

export interface EmailOutboxItem {
  id: string;
  recipient_email: string;
  subject: string;
  body: string;
  created_at: string;
}

export interface PublicCapabilities {
  paidPaymentsEnabled: boolean;
  demoMode: boolean;
  mockSimulationEnabled: boolean;
}

