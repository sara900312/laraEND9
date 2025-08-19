import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.42.0';

// CORS headers for browser requests
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-store-id, apikey',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json'
};

interface AssignmentResult {
  order_id: string;
  status: 'assigned' | 'unmatched' | 'error';
  store_name?: string;
  store_id?: string;
  error_message?: string;
  notified?: boolean;
  warning?: string;
}

interface StoreResponseResult {
  success: boolean;
  message?: string;
  error?: string;
  order_id?: string;
  store_id?: string;
  response_type?: 'available' | 'unavailable';
  updated_at?: string;
}

Deno.serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }

  try {
    // Initialize Supabase client
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    
    if (!supabaseUrl || !serviceRoleKey) {
      throw new Error('Missing Supabase configuration');
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false }
    });

    // Parse request body
    const body = await req.json().catch(() => ({}));
    
    console.log(`📋 auto-assign-orders request:`, {
      method: req.method,
      body,
      headers: Object.fromEntries(req.headers.entries())
    });

    // Check if this is a manual assignment request
    if (body.orderId && body.storeId) {
      return await handleManualAssignment(supabase, body, req);
    }

    // Check if this is a store response request
    if (body.order_id && body.response_type) {
      return await handleStoreResponse(supabase, body, req);
    }

    // Default: Auto-assign all pending orders
    return await handleAutoAssignment(supabase);

  } catch (error) {
    console.error('❌ Edge Function error:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message || 'Internal server error'
    }), {
      status: 500,
      headers: corsHeaders
    });
  }
});

async function handleManualAssignment(supabase: any, body: any, req: Request) {
  const { orderId, storeId, mode } = body;
  
  console.log(`🎯 Manual assignment:`, { orderId, storeId, mode });

  // Validate parameters
  if (!orderId || !storeId) {
    return new Response(JSON.stringify({
      success: false,
      error: 'orderId and storeId are required'
    }), {
      status: 400,
      headers: corsHeaders
    });
  }

  try {
    // Check if order exists and is assignable
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, order_code, customer_name, order_status, assigned_store_id')
      .eq('id', orderId)
      .single();

    if (orderError || !order) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Order not found'
      }), {
        status: 404,
        headers: corsHeaders
      });
    }

    // Check if store exists
    const { data: store, error: storeError } = await supabase
      .from('stores')
      .select('id, name')
      .eq('id', storeId)
      .single();

    if (storeError || !store) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Store not found'
      }), {
        status: 404,
        headers: corsHeaders
      });
    }

    // Assign order to store
    const { error: updateError } = await supabase
      .from('orders')
      .update({
        assigned_store_id: storeId,
        order_status: 'assigned',
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId);

    if (updateError) {
      throw updateError;
    }

    console.log(`✅ Manual assignment successful:`, {
      orderId,
      storeName: store.name
    });

    return new Response(JSON.stringify({
      success: true,
      message: `Order ${order.order_code || orderId.slice(0, 8)} assigned to ${store.name}`,
      order_id: orderId,
      store_id: storeId,
      store_name: store.name,
      order_status: 'assigned'
    }), {
      status: 200,
      headers: corsHeaders
    });

  } catch (error) {
    console.error('❌ Manual assignment error:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message || 'Failed to assign order'
    }), {
      status: 500,
      headers: corsHeaders
    });
  }
}

async function handleStoreResponse(supabase: any, body: any, req: Request): Promise<Response> {
  const { order_id, response_type, rejection_reason } = body;
  const storeId = req.headers.get('x-store-id');
  
  console.log(`🏪 Store response:`, { order_id, response_type, storeId, rejection_reason });

  // Validate parameters
  if (!order_id || !response_type) {
    return new Response(JSON.stringify({
      success: false,
      error: 'order_id and response_type are required'
    }), {
      status: 400,
      headers: corsHeaders
    });
  }

  if (!['available', 'unavailable'].includes(response_type)) {
    return new Response(JSON.stringify({
      success: false,
      error: 'response_type must be "available" or "unavailable"'
    }), {
      status: 400,
      headers: corsHeaders
    });
  }

  if (!storeId) {
    return new Response(JSON.stringify({
      success: false,
      error: 'x-store-id header is required'
    }), {
      status: 400,
      headers: corsHeaders
    });
  }

  try {
    // Check if order is assigned to this store
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, order_code, assigned_store_id, order_status')
      .eq('id', order_id)
      .single();

    if (orderError || !order) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Order not found'
      }), {
        status: 404,
        headers: corsHeaders
      });
    }

    if (order.assigned_store_id !== storeId) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Order not assigned to this store'
      }), {
        status: 403,
        headers: corsHeaders
      });
    }

    // Update order with store response
    const updateData: any = {
      store_response_status: response_type,
      store_response_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    // Add rejection reason if unavailable
    if (response_type === 'unavailable' && rejection_reason) {
      updateData.rejection_reason = rejection_reason;
    }

    // Update order status based on response
    if (response_type === 'available') {
      updateData.order_status = 'confirmed';
    } else if (response_type === 'unavailable') {
      updateData.order_status = 'rejected';
    }

    const { error: updateError } = await supabase
      .from('orders')
      .update(updateData)
      .eq('id', order_id);

    if (updateError) {
      throw updateError;
    }

    console.log(`✅ Store response recorded:`, {
      order_id,
      response_type,
      storeId
    });

    const result: StoreResponseResult = {
      success: true,
      message: `Order response recorded successfully`,
      order_id,
      store_id: storeId,
      response_type,
      updated_at: updateData.updated_at
    };

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: corsHeaders
    });

  } catch (error) {
    console.error('❌ Store response error:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message || 'Failed to record store response'
    }), {
      status: 500,
      headers: corsHeaders
    });
  }
}

async function handleAutoAssignment(supabase: any) {
  console.log(`⚡ Starting auto-assignment process`);

  try {
    // Get all pending orders
    const { data: pendingOrders, error: ordersError } = await supabase
      .from('orders')
      .select('id, order_code, customer_name, main_store_name, order_status')
      .in('order_status', ['pending', 'قيد الانتظار'])
      .is('assigned_store_id', null);

    if (ordersError) {
      throw ordersError;
    }

    // Get all stores
    const { data: stores, error: storesError } = await supabase
      .from('stores')
      .select('id, name, email')
      .order('name');

    if (storesError) {
      throw storesError;
    }

    console.log(`📊 Auto-assignment scope:`, {
      pendingOrders: pendingOrders?.length || 0,
      availableStores: stores?.length || 0
    });

    const results: AssignmentResult[] = [];
    let assignedCount = 0;
    let unmatchedCount = 0;
    let errorCount = 0;
    let notifiedCount = 0;
    let notificationFailedCount = 0;

    if (!pendingOrders || pendingOrders.length === 0) {
      return new Response(JSON.stringify({
        success: true,
        message: 'No pending orders to assign',
        assigned_count: 0,
        unmatched_count: 0,
        error_count: 0,
        notified_count: 0,
        notification_failed_count: 0,
        results: []
      }), {
        status: 200,
        headers: corsHeaders
      });
    }

    // Process each pending order
    for (const order of pendingOrders) {
      try {
        if (!order.main_store_name) {
          results.push({
            order_id: order.id,
            status: 'unmatched',
            error_message: 'No main_store_name specified'
          });
          unmatchedCount++;
          continue;
        }

        // Find matching store
        const matchingStore = stores?.find(store => 
          store.name.toLowerCase().trim() === order.main_store_name.toLowerCase().trim()
        );

        if (!matchingStore) {
          results.push({
            order_id: order.id,
            status: 'unmatched',
            error_message: `No store found matching "${order.main_store_name}"`
          });
          unmatchedCount++;
          continue;
        }

        // Assign order to store
        const { error: assignError } = await supabase
          .from('orders')
          .update({
            assigned_store_id: matchingStore.id,
            order_status: 'assigned',
            updated_at: new Date().toISOString()
          })
          .eq('id', order.id);

        if (assignError) {
          results.push({
            order_id: order.id,
            status: 'error',
            error_message: assignError.message
          });
          errorCount++;
          continue;
        }

        // Mark as successfully assigned
        const result: AssignmentResult = {
          order_id: order.id,
          status: 'assigned',
          store_name: matchingStore.name,
          store_id: matchingStore.id
        };

        // Try to send notification if store has email
        if (matchingStore.email) {
          try {
            // Here you would integrate with an email service
            // For now, we'll just mark it as notified
            result.notified = true;
            notifiedCount++;
            console.log(`📧 Would send notification to ${matchingStore.email} for order ${order.order_code}`);
          } catch (notificationError) {
            result.notified = false;
            result.warning = 'Failed to send notification';
            notificationFailedCount++;
            console.warn(`⚠️ Notification failed for ${matchingStore.email}:`, notificationError);
          }
        } else {
          result.notified = false;
          result.warning = 'No email address for store';
          notificationFailedCount++;
        }

        results.push(result);
        assignedCount++;

      } catch (orderError) {
        results.push({
          order_id: order.id,
          status: 'error',
          error_message: orderError.message
        });
        errorCount++;
      }
    }

    console.log(`✅ Auto-assignment completed:`, {
      assigned: assignedCount,
      unmatched: unmatchedCount,
      errors: errorCount,
      notified: notifiedCount,
      notificationFailed: notificationFailedCount
    });

    return new Response(JSON.stringify({
      success: true,
      message: `Auto-assignment completed: ${assignedCount} assigned, ${unmatchedCount} unmatched`,
      assigned_count: assignedCount,
      unmatched_count: unmatchedCount,
      error_count: errorCount,
      notified_count: notifiedCount,
      notification_failed_count: notificationFailedCount,
      total_orders: pendingOrders.length,
      results
    }), {
      status: 200,
      headers: corsHeaders
    });

  } catch (error) {
    console.error('❌ Auto-assignment error:', error);
    return new Response(JSON.stringify({
      success: false,
      error: error.message || 'Auto-assignment failed'
    }), {
      status: 500,
      headers: corsHeaders
    });
  }
}
