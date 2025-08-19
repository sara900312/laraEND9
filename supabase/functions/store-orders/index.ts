import { createClient } from 'npm:@supabase/supabase-js@2.42.0';

Deno.serve(async (req) => {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-store-id',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json'
  };

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

  if (!supabaseUrl || !serviceRoleKey) {
    return new Response(JSON.stringify({ error: 'Missing environment variables' }), { status: 500, headers: corsHeaders });
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

  try {
    const url = new URL(req.url);
    const method = req.method;
    const store_id = req.headers.get('x-store-id');
    const isAdminMode = url.searchParams.get('adminMode') === 'true';

    if (!store_id && !isAdminMode) {
      return new Response(JSON.stringify({ error: "Missing x-store-id header" }), { status: 400, headers: corsHeaders });
    }

    // ===== POST: الرد على الطلب =====
    if (method === 'POST') {
      const body = await req.json();
      const { order_id, response_type } = body;

      if (!order_id || !response_type) return new Response(JSON.stringify({ error: "Missing order_id or response_type" }), { status: 400, headers: corsHeaders });

      const { data: order, error: orderError } = await supabase.from("orders").select("*").eq("id", order_id).maybeSingle();
      if (orderError || !order) return new Response(JSON.stringify({ error: "Order not found" }), { status: 404, headers: corsHeaders });

      if (!order.assigned_store_id && !isAdminMode) return new Response(JSON.stringify({ error: "assigned_store_id is missing for this order" }), { status: 400, headers: corsHeaders });
      if (!isAdminMode && order.assigned_store_id !== store_id) return new Response(JSON.stringify({ error: "Order not assigned to your store" }), { status: 403, headers: corsHeaders });

      const status = response_type === "available" ? "available" :
                     response_type === "unavailable" ? "unavailable" :
                     response_type === "customer_rejected" ? "customer_rejected" : null;
      if (!status) return new Response(JSON.stringify({ error: "Invalid response_type" }), { status: 400, headers: corsHeaders });

      // تحديث حالة الرد في جدول store_order_responses
      const { error: upsertError } = await supabase.from("store_order_responses").upsert({
        order_id,
        store_id: store_id || order.assigned_store_id,
        status
      });
      if (upsertError) return new Response(JSON.stringify({ error: upsertError.message }), { status: 500, headers: corsHeaders });

      // تحديث حالة الطلب نفسه
      let orderStatus;
      if (status === 'available') {
        orderStatus = 'confirmed';
      } else if (status === 'customer_rejected') {
        orderStatus = 'customer_rejected';
      } else {
        orderStatus = 'rejected';
      }

      await supabase.from("orders").update({
        store_response_status: status,
        store_response_at: new Date().toISOString(),
        order_status: orderStatus
      }).eq("id", order_id);

      return new Response(JSON.stringify({ success: true, message: `��م تسجيل الرد: ${status}` }), { status: 200, headers: corsHeaders });
    }

    // ===== GET: جلب تفاصيل الطلب المقسمة =====
    if (method === 'GET') {
      const orderId = url.searchParams.get('orderId');
      if (!orderId) return new Response(JSON.stringify({ error: 'Missing orderId in query' }), { status: 400, headers: corsHeaders });

      const { data: order, error: orderError } = await supabase.from('orders').select('*').eq('id', orderId).maybeSingle();
      if (orderError || !order) return new Response(JSON.stringify({ error: 'Order not found' }), { status: 404, headers: corsHeaders });

      // جلب عناصر الطلب من حقل items أو من جدول order_items إذا وجد
      let items = [];
      if (order.items && Array.isArray(order.items)) {
        items = order.items;
      } else {
        // محاولة جلب من جدول order_items إذا وجد
        const { data: orderItems } = await supabase.from('order_items').select(`
          quantity, price, discounted_price, product_id, product_name,
          store_id, main_store_name,
          products:product_id (name)
        `).eq('order_id', orderId);
        
        if (orderItems && orderItems.length > 0) {
          items = orderItems;
        }
      }

      const { data: responses } = await supabase.from("store_order_responses").select("store_id, status").eq("order_id", orderId);

      const storeMap = {};
      items.forEach((item, idx) => {
        const sId = item.store_id || 'unknown';
        const sName = item.main_store || item.main_store_name || 'متجر غير معروف';
        if (!storeMap[sId]) storeMap[sId] = { storeId: sId, storeName: sName, items: [], status: 'pending' };

        const storeResponse = responses?.find((r) => r.store_id === sId);
        storeMap[sId].status = storeResponse?.status || 'pending';

        storeMap[sId].items.push({
          product_name: item.product_name?.trim() || item.products?.name?.trim() || item.name?.trim() || `منتج رقم ${idx + 1}`,
          quantity: item.quantity || 1,
          price: item.price || 0,
          discounted_price: item.discounted_price || item.price || 0
        });
      });

      let showCustomerData = isAdminMode ? true : false;
      if (!isAdminMode && store_id) {
        const storeResp = responses?.find((r) => r.store_id === store_id);
        showCustomerData = storeResp?.status === "available";
      }

      const sanitizedOrder = {
        ...order,
        customer_name: showCustomerData ? order.customer_name : null,
        customer_phone: showCustomerData ? order.customer_phone : null,
        customer_address: showCustomerData ? order.customer_address : null,
        customer_notes: showCustomerData ? order.customer_notes : null,
        stores: Object.values(storeMap)
      };

      return new Response(JSON.stringify({ success: true, order: sanitizedOrder }), { status: 200, headers: corsHeaders });
    }

    // ===== دالة Auto-Assign Orders =====
    if (url.pathname.endsWith('/auto-assign-orders') || url.searchParams.get('action') === 'auto-assign') {
      console.log('🚀 Starting auto-assign process...');
      
      const { data: pendingOrders, error: pendingError } = await supabase
        .from('orders')
        .select('*')
        .eq('order_status', 'pending');
      
      if (pendingError) throw pendingError;
      
      if (!pendingOrders || pendingOrders.length === 0) {
        return new Response(JSON.stringify({ 
          success: true,
          message: 'لا توجد طلبات معلقة للتخصيص',
          assigned_count: 0,
          total_orders: 0
        }), { status: 200, headers: corsHeaders });
      }

      const { data: stores, error: storesError } = await supabase.from('stores').select('*');
      if (storesError) throw storesError;

      const storesMap = {};
      stores.forEach(s => { storesMap[s.name.toLowerCase().trim()] = s; });

      let assignedCount = 0;
      let unmatchedCount = 0;
      let errorCount = 0;

      for (const order of pendingOrders) {
        try {
          if (!order.main_store_name) {
            unmatchedCount++;
            continue;
          }

          // البحث عن المتجر المطابق بالاسم
          const matchingStore = storesMap[order.main_store_name.toLowerCase().trim()];
          
          if (!matchingStore) {
            console.log(`❌ لم يتم العثور على متجر مطابق لـ: ${order.main_store_name}`);
            unmatchedCount++;
            continue;
          }

          // تعيين الطلب للمتجر
          const { error: updateError } = await supabase
            .from('orders')
            .update({
              assigned_store_id: matchingStore.id,
              order_status: 'assigned',
              updated_at: new Date().toISOString()
            })
            .eq('id', order.id);

          if (updateError) {
            console.error(`❌ خطأ في تعيين الطل�� ${order.id}:`, updateError);
            errorCount++;
            continue;
          }

          console.log(`✅ تم تعيين الطلب ${order.order_code || order.id} للمتجر ${matchingStore.name}`);
          assignedCount++;

        } catch (orderError) {
          console.error(`❌ خطأ في معالجة الطلب ${order.id}:`, orderError);
          errorCount++;
        }
      }

      console.log(`✅ انتهى التعيين التلقائي: ${assignedCount} معين، ${unmatchedCount} غير مطابق، ${errorCount} خطأ`);

      return new Response(JSON.stringify({ 
        success: true, 
        message: `تم تخصيص ${assignedCount} طلب من أصل ${pendingOrders.length}`,
        assigned_count: assignedCount,
        unmatched_count: unmatchedCount,
        error_count: errorCount,
        total_orders: pendingOrders.length
      }), { status: 200, headers: corsHeaders });
    }

    return new Response(JSON.stringify({ error: 'Unsupported request method or path' }), { status: 405, headers: corsHeaders });

  } catch (error) {
    console.error('❌ Edge Function Error:', error);
    return new Response(JSON.stringify({ error: error.message || 'Internal Server Error' }), { status: 500, headers: corsHeaders });
  }
});
