import { confirmDialog, messageDialog } from "./ConfirmDialog"
import PhotoManager from "./PhotoManager";
import InstitutionalEditor from "./InstitutionalEditor";
import CouponManager from "./CouponManager";
import CampaignManager from "./CampaignManager";
import CashbackManager from "./CashbackManager";
import FeaturedProductsManager from "./FeaturedProductsManager";
import ReferralManager from "./ReferralManager";
import { ImageOff } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Handshake,
  RefreshCw,
  ShoppingCart,
  BadgePercent,
  Building2,
  Camera,
  CheckSquare,
  CircleX,
  ClipboardCheck,
  Eye,
  EyeOff,
  ImagePlus,
  KeyRound,
  ChevronRight,
  Home,
  LoaderCircle,
  LogOut,
  PackageCheck,
  Pencil,
  Plus,
  Save,
  Search,
  Star,
  ShieldCheck,
  Tag,
  Trash2,
  UserCheck,
  Users,
  X,
} from "lucide-react";
import { authenticatedFetch } from "./api";
import { formatBrasiliaDateTime, money } from "./data";
import { formatCatalogName } from "./catalog";
import OrderProgress from "./OrderProgress";
import { formatDeliveryDate, orderStatusLabel, orderStatusLabels } from "./orderStatus";
import { supabase } from "./supabase";
import { PageSkeleton, StaffContentSkeleton } from "./Skeleton";
import type {
  Banner,
  CatalogCategory,
  CatalogDepartment,
  CatalogSupplier,
  Customer,
  DiscountCampaign,
  Order,
  StaffCatalogProduct,
  StaffUser,
} from "./types";
import { formatDocument, formatPhone, formatPostalCode } from "./validation";

type Tab =
  | "orders"
  | "abandoned"
  | "customers"
  | "campaigns"
  | "cashback"
  | "coupons"
  | "banners"
  | "photos"
  | "featured"
  | "institutional"
  | "categories"
  | "users"
  | "referrals"
  | "settings";

type AbandonedCart = {
  customerId: number; customerCode: number | null; name: string; legalName: string;
  document: string; email: string; phone: string; postalCode: string;
  addressLine: string; addressNumber: string; addressComplement: string;
  neighborhood: string; city: string; state: string; updatedAt: string;
  subtotal: number | null;
  items: { code: number; name: string; quantity: number; unitPrice: number | null; lineTotal: number | null; image: string }[];
};

type AbandonedCartsResponse = {
  carts: AbandonedCart[];
  minimumIdleMinutes: number;
  scopeConfigured: boolean;
};

type OfficialCustomerPreview = {
  code: number;
  document: string;
  personType: "CPF" | "CNPJ";
  name: string;
  tradeName: string;
  email: string;
  phone: string;
  postalCode: string;
  addressLine: string;
  addressNumber: string;
  addressComplement: string;
  neighborhood: string;
  city: string;
  state: string;
  creditLimit: number;
  blocked: boolean;
};

type CustomerLinkDialog = {
  customer: Customer;
  externalId: string;
  preview: OfficialCustomerPreview | null;
  error: string;
  loading: boolean;
};

const bannerNavigationOptions = [
  ["/", "Página inicial"],
  ["/#produtos", "Catálogo de produtos"],
  ["/?modo=mais-vendidos#produtos", "Mais vendidos"],
  ["/#parceiros", "Parceiros"],
  ["/pedidos", "Meus pedidos"],
  ["/conta", "Minha conta"],
] as const;

const bannerDestinationLabels: Record<Banner["destinationType"], string> = {
  navigation: "Navegação no e-commerce",
  sections: "Seções",
  products: "Produtos",
  suppliers: "Fornecedores",
  campaigns: "Campanha de desconto",
};

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await authenticatedFetch(url, options);
  const body = await response.text();
  const data = body ? JSON.parse(body) : {};
  if (!response.ok)
    throw new Error(data.message || "Não foi possível concluir a operação.");
  return data;
}

function paymentLabel(value: string) {
  return (
    (
      {
        avista: "À vista",
        "7_dias": "7 dias",
        "14_dias": "14 dias",
        "28_dias": "28 dias",
        "4_14_dias": "4/14 dias",
        "14_28_dias": "14/28 dias",
      } as Record<string, string>
    )[value] || value
  );
}

function normalizeSearch(value: string) {
  return value
    .toLocaleLowerCase("pt-BR")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function toBrasiliaInput(value: string | null) {
  if (!value) return "";
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(value));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function fromBrasiliaInput(value: string) {
  return value ? new Date(`${value}:00-03:00`).toISOString() : null;
}

function abandonedDays(value: string) {
  const elapsed = Date.now() - new Date(value).getTime();
  return Math.max(1, Math.floor(elapsed / 86_400_000));
}

function titleCaseName(value: string) {
  return value.toLocaleLowerCase("pt-BR").replace(/(^|[^\p{L}])(\p{L})/gu, (_, separator: string, letter: string) =>
    separator + letter.toLocaleUpperCase("pt-BR"),
  );
}

export default function StaffPortal() {
  const [showLoginPassword, setShowLoginPassword] = useState(false);
  const [user, setUser] = useState<StaffUser | null>(null);
  const [ready, setReady] = useState(false);
  const [initialDataLoading, setInitialDataLoading] = useState(true);
  const [tab, setTab] = useState<Tab>("orders");
  const [orders, setOrders] = useState<Order[]>([]);
  const [abandonedCarts, setAbandonedCarts] = useState<AbandonedCart[]>([]);
  const [abandonedScopeConfigured, setAbandonedScopeConfigured] = useState(true);
  const [expandedAbandonedCart, setExpandedAbandonedCart] = useState<number | null>(null);
  const [pendingCustomers, setPendingCustomers] = useState<Customer[]>([]);
  const [approvedCustomers, setApprovedCustomers] = useState<Customer[]>([]);
  const [customerSearch, setCustomerSearch] = useState("");
  const [customerSearchResults, setCustomerSearchResults] = useState<Customer[]>([]);
  const [customerSearchLoading, setCustomerSearchLoading] = useState(false);
  const [customerLinkDialog, setCustomerLinkDialog] = useState<CustomerLinkDialog | null>(null);
  const [banners, setBanners] = useState<Banner[]>([]);
  const [bannerPlacementFilter, setBannerPlacementFilter] = useState<"hero" | "catalog">("hero");
  const [campaigns, setCampaigns] = useState<DiscountCampaign[]>([]);
  const [editingBanner, setEditingBanner] = useState<Banner | null>(null);
  const [bannerError, setBannerError] = useState("");
  const [catalogDepartments, setCatalogDepartments] = useState<
    CatalogDepartment[]
  >([]);
  const [users, setUsers] = useState<StaffUser[]>([]);
  const [orderSearch, setOrderSearch] = useState("");
  const [orderPeriod, setOrderPeriod] = useState("all");
  const [orderStatusFilter, setOrderStatusFilter] = useState("all");
  const [abandonedSearch, setAbandonedSearch] = useState("");
  const [categories, setCategories] = useState<CatalogCategory[]>([]);
  const [catalogProducts, setCatalogProducts] = useState<StaffCatalogProduct[]>(
    [],
  );
  const [suppliers, setSuppliers] = useState<CatalogSupplier[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | null>(
    null,
  );
  const [selectedProductIds, setSelectedProductIds] = useState<Set<number>>(
    new Set(),
  );
  const [productSearch, setProductSearch] = useState("");
  const [supplierFilter, setSupplierFilter] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [newUserRole, setNewUserRole] = useState<StaffUser["role"]>("COMERCIAL");

  function loadAbandonedCarts() {
    return api<AbandonedCartsResponse>("/api/staff/abandoned-carts").then((data) => {
      setAbandonedCarts(data.carts);
      setAbandonedScopeConfigured(data.scopeConfigured);
    });
  }

  useEffect(() => {
    if (!notice) return undefined;
    void messageDialog(notice).then(() => setNotice(""));
    return undefined;
  }, [notice]);

  useEffect(() => {
    api<{ user: StaffUser }>("/api/staff/auth/me")
      .then((data) => {
        setUser(data.user);
        if (data.user.role === "MARKETING") setTab("photos");
        if (data.user.role === "TELEVENDAS") setTab("abandoned");
        if (data.user.role === "COBRANCA") setTab("customers");
      })
      .catch(() => setUser(null))
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    if (!user) return;
    if (user.role === "TELEVENDAS") {
      loadAbandonedCarts()
        .catch((requestError) => setError(requestError.message))
        .finally(() => setInitialDataLoading(false));
      return;
    }
    if (user.role === "COBRANCA") {
      Promise.all([
        api<{ customers: Customer[] }>(
          "/api/staff/customers?status=pending",
        ).then((data) => setPendingCustomers(data.customers)),
        api<{ customers: Customer[] }>(
          "/api/staff/customers?status=approved&recent=5",
        ).then((data) => setApprovedCustomers(data.customers)),
      ]).catch((requestError) => setError(requestError.message))
        .finally(() => setInitialDataLoading(false));
      return;
    }
    const requests: Promise<unknown>[] = [
      api<{ banners: Banner[] }>("/api/staff/banners").then((data) =>
        setBanners(data.banners),
      ),
      api<{ departments: CatalogDepartment[] }>("/api/catalog/navigation").then(
        (data) => setCatalogDepartments(data.departments),
      ),
      api<{ products: StaffCatalogProduct[]; suppliers: CatalogSupplier[] }>(
        "/api/staff/catalog-products",
      ).then((data) => {
        setCatalogProducts(data.products);
        setSuppliers(data.suppliers);
      }),
      api<{ campaigns: DiscountCampaign[] }>("/api/staff/campaigns").then(
        (data) => setCampaigns(data.campaigns),
      ),
    ];
    if (user.role !== "MARKETING") {
      requests.push(
        api<{ orders: Order[] }>("/api/staff/orders").then((data) =>
          setOrders(data.orders),
        ),
      );
      requests.push(
        api<{ customers: Customer[] }>(
          "/api/staff/customers?status=pending",
        ).then((data) => setPendingCustomers(data.customers)),
      );
      requests.push(
        api<{ customers: Customer[] }>(
          "/api/staff/customers?status=approved&recent=5",
        ).then((data) => setApprovedCustomers(data.customers)),
      );
    }
    if (user.role === "ADMIN")
      requests.push(
        api<{ users: StaffUser[] }>("/api/staff/users").then((data) =>
          setUsers(data.users),
        ),
      );
    if (user.role === "ADMIN")
      requests.push(loadAbandonedCarts());
    Promise.allSettled(requests)
      .then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") setError(failed.reason instanceof Error ? failed.reason.message : "Não foi possível carregar alguns dados da gestão.");
      })
      .finally(() => setInitialDataLoading(false));
  }, [user]);

  useEffect(() => {
    if (!user || tab !== "customers" || !["ADMIN", "COMERCIAL", "COBRANCA"].includes(user.role)) return;
    let cancelled = false;
    const query = customerSearch.trim();
    if (!query) {
      setCustomerSearchResults([]);
      setCustomerSearchLoading(false);
      return;
    }
    const timeout = window.setTimeout(() => {
      setCustomerSearchLoading(true);
      api<{ customers: Customer[] }>(
        `/api/staff/customers?status=approved&q=${encodeURIComponent(query)}`,
      )
        .then((data) => {
          if (!cancelled) setCustomerSearchResults(data.customers);
        })
        .catch((requestError) => {
          if (!cancelled) setError(requestError.message);
        })
        .finally(() => {
          if (!cancelled) setCustomerSearchLoading(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [customerSearch, tab, user]);

  const filteredCatalogProducts = useMemo(() => {
    const search = normalizeSearch(productSearch.trim());
    const tokens = search.split(/[\s,;]+/).filter(Boolean);
    const multipleCodes =
      tokens.length > 1 && tokens.every((token) => /^\d+$/.test(token));
    return catalogProducts.filter((product) => {
      const matchesSupplier =
        !supplierFilter || String(product.supplierId) === supplierFilter;
      const text = normalizeSearch(
        `${product.code} ${product.name} ${product.brand} ${product.package}`,
      );
      const matchesSearch =
        !tokens.length ||
        (multipleCodes
          ? tokens.some((token) => String(product.code).includes(token))
          : tokens.every((token) => text.includes(token)));
      return matchesSupplier && matchesSearch;
    });
  }, [catalogProducts, productSearch, supplierFilter]);

  const selectedCategory = categories.find(
    (category) => category.id === selectedCategoryId,
  );
  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const form = new FormData(event.currentTarget);
    try {
      const email = String(form.get("email"));
      const password = String(form.get("password"));
      const supabaseResult = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      let data: { user: StaffUser };
      if (!supabaseResult.error) {
        await api("/api/auth/link", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        data = await api<{ user: StaffUser }>("/api/staff/auth/me");
      } else {
        // Compatibilidade temporária para as contas internas anteriores à migração.
        data = await api<{ user: StaffUser }>("/api/staff/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
      }
      setTab(
        data.user.role === "MARKETING"
          ? "photos"
          : data.user.role === "TELEVENDAS"
            ? "abandoned"
            : data.user.role === "COBRANCA"
              ? "customers"
              : "orders",
      );
      setInitialDataLoading(true);
      setUser(data.user);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível entrar.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function logout() {
    try {
      await Promise.all([
        supabase.auth.signOut(),
        fetch("/api/staff/auth/logout", { method: "POST" }),
      ]);
    } finally {
      window.location.reload();
    }
  }

  function changeTab(nextTab: Tab) {
    setTab(nextTab);
    setError("");
    setBannerError("");
    setNotice("");
  }

  function addBanner() {
    setError("");
    setBannerError("");
    setNotice("");
    const nextPosition =
      Math.max(
        0,
        ...banners
          .filter((banner) => banner.placement === bannerPlacementFilter)
          .map((banner) => banner.position),
      ) + 1;
    setEditingBanner({
      id: -Date.now(),
      title: "",
      altText: "",
      imageUrl: "",
      mobileImageUrl: "",
      targetUrl: "#produtos",
      sectionCode: null,
      destinationType: "navigation",
      destinationValues: [],
      navigationPath: "/#produtos",
      position: nextPosition,
      active: true,
      placement: bannerPlacementFilter,
      startsAt: null,
      endsAt: null,
    });
  }

  const filteredAbandonedCarts = useMemo(() => {
    const term = normalizeSearch(abandonedSearch).trim();
    if (!term) return abandonedCarts;
    const digits = abandonedSearch.replace(/\D/g, "");
    return abandonedCarts.filter((cart) =>
      normalizeSearch([cart.name, cart.legalName, cart.customerCode ?? "", cart.email, cart.city].join(" ")).includes(term)
      || (Boolean(digits) && String(cart.document || "").includes(digits)),
    );
  }, [abandonedCarts, abandonedSearch]);

  const filteredOrders = useMemo(() => {
    const term = normalizeSearch(orderSearch).trim();
    const digits = orderSearch.replace(/\D/g, "");
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const since = orderPeriod === "all"
      ? null
      : orderPeriod === "today"
        ? startOfToday
        : startOfToday - (Number(orderPeriod) - 1) * 86400000;
    return orders.filter((order) => {
      if (orderStatusFilter !== "all" && order.status !== orderStatusFilter) return false;
      if (since !== null && new Date(order.createdAt).getTime() < since) return false;
      if (!term) return true;
      const text = normalizeSearch([
        order.number,
        order.winthorOrderNumber ?? "",
        order.customer.tradeName,
        order.customer.legalName,
        order.customer.email,
      ].join(" "));
      if (text.includes(term)) return true;
      return Boolean(digits) && String(order.customer.document || "").includes(digits);
    });
  }, [orders, orderSearch, orderPeriod, orderStatusFilter]);

  async function deleteBanner(banner: Banner) {
    if (!(await confirmDialog({ title: "Excluir banner?", message: `O banner “${banner.title || "novo banner"}” deixará de aparecer na loja.`, confirmLabel: "Excluir banner", icon: "delete" })))
      return;
    if (banner.id < 0) {
      setEditingBanner(null);
      return;
    }
    setLoading(true);
    setError("");
    setBannerError("");
    setNotice("");
    try {
      await api(`/api/staff/banners/${banner.id}`, { method: "DELETE" });
      setBanners((current) => current.filter((item) => item.id !== banner.id));
      setEditingBanner(null);
      setNotice("Banner excluído com sucesso.");
    } catch (requestError) {
      setBannerError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível excluir o banner.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function selectBannerImage(file?: File, mobile = false) {
    if (!file?.size) return;
    if (file.size > 10 * 1024 * 1024) {
      setBannerError("A imagem deve ter no máximo 10 MB.");
      return;
    }
    if (
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
        file.type,
      )
    ) {
      setBannerError("Use uma imagem PNG, JPG, WEBP ou GIF.");
      return;
    }
    if (file.type === "image/gif" && editingBanner?.placement !== "hero") {
      setBannerError("GIF animado é permitido somente no banner principal.");
      return;
    }
    try {
      const imageDataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      setBannerError("");
      setEditingBanner((current) =>
        current
          ? mobile
            ? { ...current, mobileImageDataUrl: imageDataUrl, mobileImageUrl: imageDataUrl }
            : { ...current, imageDataUrl, imageUrl: imageDataUrl }
          : current,
      );
    } catch {
      setBannerError("Não foi possível abrir a imagem selecionada.");
    }
  }

  async function saveBanner(banner: Banner) {
    setLoading(true);
    setError("");
    setBannerError("");
    setNotice("");
    try {
      const payload = {
        title: banner.title,
        altText: banner.altText,
        targetUrl: banner.targetUrl,
        position: banner.position,
        active: banner.active,
        sectionCode: banner.sectionCode,
        destinationType: banner.destinationType,
        destinationValues: banner.destinationValues,
        navigationPath: banner.navigationPath,
        placement: banner.placement,
        imageDataUrl: banner.imageDataUrl || "",
        mobileImageDataUrl: banner.mobileImageDataUrl || "",
        startsAt: banner.startsAt,
        endsAt: banner.endsAt,
      };
      await api(
        banner.id > 0
          ? `/api/staff/banners/${banner.id}`
          : "/api/staff/banners",
        {
          method: banner.id > 0 ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = await api<{ banners: Banner[] }>("/api/staff/banners");
      setBanners(data.banners);
      setEditingBanner(null);
      setNotice("Banner salvo com sucesso.");
    } catch (requestError) {
      setBannerError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível salvar o banner.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function createUser(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      await api("/api/staff/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.get("name"),
          email: form.get("email"),
          password: form.get("password"),
          role: form.get("role"),
          televendasCode: form.get("televendasCode"),
        }),
      });
      const data = await api<{ users: StaffUser[] }>("/api/staff/users");
      setUsers(data.users);
      setNotice("Usuário criado com sucesso.");
      formElement.reset();
      setNewUserRole("COMERCIAL");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível criar o usuário.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function updateTelevendasCode(event: React.FormEvent<HTMLFormElement>, staffUserId: number) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const form = new FormData(event.currentTarget);
    try {
      const data = await api<{ user: StaffUser; sellerCodes: number[] }>(
        `/api/staff/users/${staffUserId}/televendas-code`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ televendasCode: form.get("televendasCode") }),
        },
      );
      setUsers((current) => current.map((item) => item.id === staffUserId ? data.user : item));
      setNotice(`Código salvo. Carteira vinculada aos códigos ${data.sellerCodes.join(", ")}.`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Não foi possível salvar o código de televendas.");
    } finally {
      setLoading(false);
    }
  }

  function selectCategory(category: CatalogCategory) {
    setSelectedCategoryId(category.id);
    setSelectedProductIds(new Set(category.productIds || []));
    setProductSearch("");
    setSupplierFilter("");
    setError("");
    setNotice("");
  }

  async function refreshCategories(preferredId?: number) {
    const data = await api<{ categories: CatalogCategory[] }>(
      "/api/staff/categories",
    );
    setCategories(data.categories);
    const next =
      data.categories.find(
        (category) => category.id === (preferredId ?? selectedCategoryId),
      ) || data.categories[0];
    if (next) {
      setSelectedCategoryId(next.id);
      setSelectedProductIds(new Set(next.productIds || []));
    } else {
      setSelectedCategoryId(null);
      setSelectedProductIds(new Set());
    }
  }

  async function createCategory(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    try {
      const data = await api<{ category: CatalogCategory }>(
        "/api/staff/categories",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: form.get("name") }),
        },
      );
      await refreshCategories(data.category.id);
      setNotice(`Categoria “${data.category.name}” criada.`);
      formElement.reset();
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível criar a categoria.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function deleteCategory(category: CatalogCategory) {
    if (
      !(await confirmDialog({
        title: "Excluir categoria?",
        message: `A categoria “${category.name}” será excluída. Os produtos não serão excluídos.`,
        confirmLabel: "Excluir categoria",
        icon: "delete",
      }))
    )
      return;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      await api(`/api/staff/categories/${category.id}`, { method: "DELETE" });
      await refreshCategories();
      setNotice("Categoria excluída. Os produtos continuam no catálogo.");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível excluir a categoria.",
      );
    } finally {
      setLoading(false);
    }
  }

  function toggleProduct(productId: number) {
    setSelectedProductIds((current) => {
      const next = new Set(current);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  function toggleVisibleProducts() {
    const visibleIds = filteredCatalogProducts.map((product) => product.id);
    const allSelected =
      visibleIds.length > 0 &&
      visibleIds.every((id) => selectedProductIds.has(id));
    setSelectedProductIds((current) => {
      const next = new Set(current);
      for (const id of visibleIds) allSelected ? next.delete(id) : next.add(id);
      return next;
    });
  }

  async function saveCategoryProducts() {
    if (!selectedCategoryId) return;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      await api(`/api/staff/categories/${selectedCategoryId}/products`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productIds: [...selectedProductIds] }),
      });
      await refreshCategories(selectedCategoryId);
      setNotice(
        `${selectedProductIds.size} produtos salvos em “${selectedCategory?.name}”.`,
      );
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível salvar a categoria.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function linkWinthorOrder(
    event: React.FormEvent<HTMLFormElement>,
    order: Order,
  ) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const form = new FormData(event.currentTarget);
    try {
      const data = await api<{ order: Order }>(
        `/api/staff/orders/${order.id}/winthor`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            winthorOrderNumber: form.get("winthorOrderNumber"),
          }),
        },
      );
      setOrders((current) =>
        current.map((item) => (item.id === order.id ? data.order : item)),
      );
      setNotice(
        `${order.number} liberado e vinculado ao NUMPED ${data.order.winthorOrderNumber}.`,
      );
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível vincular o número do pedido.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function cancelStaffOrder(order: Order) {
    if (
      !(await confirmDialog({
        title: `Cancelar o pedido ${order.number}?`,
        message: <>Pedido de <strong>{order.customer.tradeName || order.customer.legalName}</strong> no valor de <strong>{money.format(order.total)}</strong>.{order.winthorOrderNumber ? " O pedido também será cancelado no WinThor." : ""} Esta ação não pode ser desfeita.</>,
        confirmLabel: "Cancelar pedido",
        cancelLabel: "Manter pedido",
        icon: "cancel",
      }))
    )
      return;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const data = await api<{ order: Order }>(
        `/api/staff/orders/${order.id}/cancel`,
        { method: "POST" },
      );
      setOrders((current) =>
        current.map((item) => (item.id === order.id ? data.order : item)),
      );
      setNotice(`${order.number} cancelado.`);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível cancelar o pedido.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function deleteCustomer(customer: Customer) {
    const name = customer.tradeName || customer.legalName;
    if (
      !(await confirmDialog({
        title: "Excluir cliente?",
        message: customer.externalId
          ? <><strong>{name}</strong> (CODCLI {customer.externalId}) perderá o acesso à loja e o e-mail ficará livre para outro cadastro.</>
          : <><strong>{name}</strong> terá o cadastro pendente excluído. Será necessário refazer o cadastro para solicitar acesso à loja.</>,
        confirmLabel: "Excluir cliente",
        icon: "delete",
      }))
    )
      return;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const data = await api<{ orderCount: number }>(
        `/api/staff/customers/${customer.id}`,
        { method: "DELETE" },
      );
      setApprovedCustomers((current) =>
        current.filter((item) => item.id !== customer.id),
      );
      setPendingCustomers((current) => current.filter((item) => item.id !== customer.id));
      setNotice(
        data.orderCount
          ? `${name} excluído. Os ${data.orderCount} pedido(s) dele foram mantidos no histórico.`
          : `${name} excluído.`,
      );
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível excluir o cliente.",
      );
    } finally {
      setLoading(false);
    }
  }

  function openCustomerLink(customer: Customer, externalId = "") {
    setCustomerLinkDialog({ customer, externalId, preview: null, error: "", loading: false });
  }

  async function previewCustomerLink(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customerLinkDialog) return;
    const externalId = Number(customerLinkDialog.externalId);
    if (!Number.isSafeInteger(externalId) || externalId < 1) {
      setCustomerLinkDialog((current) => current ? { ...current, preview: null, error: "Informe um código de cliente válido." } : null);
      return;
    }
    setCustomerLinkDialog((current) => current ? { ...current, preview: null, error: "", loading: true } : null);
    try {
      const data = await api<{ customer: OfficialCustomerPreview }>(
        `/api/staff/customers/${customerLinkDialog.customer.id}/link-preview`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ externalId }),
        },
      );
      setCustomerLinkDialog((current) => current ? { ...current, preview: data.customer, error: "", loading: false } : null);
    } catch (requestError) {
      setCustomerLinkDialog((current) => current ? {
        ...current,
        preview: null,
        loading: false,
        error: requestError instanceof Error ? requestError.message : "Não foi possível consultar o cadastro.",
      } : null);
    }
  }

  async function confirmCustomerLink() {
    if (!customerLinkDialog?.preview) return;
    const { customer, preview } = customerLinkDialog;
    setCustomerLinkDialog((current) => current ? { ...current, error: "", loading: true } : null);
    try {
      const data = await api<{
        customer: Customer;
        winthorCustomer: { code: number };
        relinked?: boolean;
      }>(`/api/staff/customers/${customer.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ externalId: preview.code }),
      });
      setPendingCustomers((current) => current.filter((item) => item.id !== customer.id));
      setApprovedCustomers((current) => [data.customer, ...current.filter((item) => item.id !== customer.id)].slice(0, 5));
      setCustomerSearchResults((current) => current.map((item) => item.id === customer.id ? data.customer : item));
      setCustomerLinkDialog(null);
      setNotice(
        data.relinked
          ? `${data.customer.tradeName || data.customer.legalName} foi vinculado novamente ao código ${data.winthorCustomer.code}.`
          : `${data.customer.tradeName || data.customer.legalName} foi aprovado com o código ${data.winthorCustomer.code}.`,
      );
    } catch (requestError) {
      setCustomerLinkDialog((current) => current ? {
        ...current,
        loading: false,
        error: requestError instanceof Error ? requestError.message : "Não foi possível vincular o cliente.",
      } : null);
    }
  }

  async function changeStaffPassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const newPassword = String(form.get("newPassword"));
    if (newPassword !== String(form.get("confirmPassword"))) {
      setError("A confirmação da senha não confere.");
      setLoading(false);
      return;
    }
    if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/.test(newPassword)) {
      setError("Use ao menos 8 caracteres, com maiúscula, minúscula e número.");
      setLoading(false);
      return;
    }
    try {
      if (user?.authProvider === "supabase") {
        const { error: updateError } = await supabase.auth.updateUser({
          password: newPassword,
        });
        if (updateError) throw updateError;
      } else {
        await api("/api/staff/password", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            currentPassword: form.get("currentPassword"),
            newPassword,
          }),
        });
      }
      formElement.reset();
      setNotice("Senha alterada com sucesso.");
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Não foi possível alterar a senha.",
      );
    } finally {
      setLoading(false);
    }
  }

  if (!ready) return <PageSkeleton />;
  if (!user)
    return (
      <main className="staff-login">
        <a href="/" className="account-back">
          <ArrowLeft size={18} /> Voltar para a loja
        </a>
        <form onSubmit={login}>
          <img src="/assets/omega-logo.png" alt="Ômega Distribuidora" />
          <span className="staff-login-icon">
            <ShieldCheck />
          </span>
          <h1>Gestão do e-Commerce</h1>
          <p>
            Acesso exclusivo para Administradores e equipes Comercial e
            Marketing.
          </p>
          <label>
            E-mail
            <input name="email" type="email" autoComplete="username" required />
          </label>
          <label>
            Senha
            <div className="staff-password-field">
              <input
                name="password"
                type={showLoginPassword ? "text" : "password"}
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                className="password-visibility"
                onClick={() => setShowLoginPassword((value) => !value)}
                aria-label={
                  showLoginPassword ? "Ocultar senha" : "Mostrar senha"
                }
              >
                {showLoginPassword ? <EyeOff /> : <Eye />}
              </button>
            </div>
          </label>
          {error && <span className="field-error">{error}</span>}
          <button className="checkout-button" disabled={loading}>
            {loading ? <LoaderCircle className="spin" /> : "Entrar"}
          </button>
          <p className="staff-login-legal">Consulte nossa <a href="/privacidade">Política de Privacidade</a> e nossos <a href="/termos-de-uso">Termos de Uso</a>.</p>
        </form>
      </main>
    );

  return (
    <div className="staff-shell">
      <aside className="staff-sidebar">
        <a href="/" className="staff-brand">
          <img src="/assets/omega-logo.png" alt="Ômega Distribuidora" />
        </a>
        <nav aria-label="Menu da gestão">
          {staffNavGroups.map((group) => {
            const items = group.items.filter((item) => item.roles.includes(user.role));
            if (!items.length) return null;
            return (
              <div className="staff-nav-group" key={group.label}>
                <span>{group.label}</span>
                {items.map((item) => {
                  const count = item.tab === "customers" ? pendingCustomers.length : item.tab === "abandoned" ? abandonedCarts.length : 0;
                  return (
                    <button
                      key={item.tab}
                      className={tab === item.tab ? "active" : ""}
                      aria-current={tab === item.tab ? "page" : undefined}
                      onClick={() => changeTab(item.tab)}
                    >
                      <item.icon /> {item.label}
                      {count > 0 && <b className="nav-count">{count}</b>}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="staff-user-footer">
          <span className="staff-avatar" aria-hidden="true">{userInitials(user.name)}</span>
          <div>
            <strong>{user.name}</strong>
            <small>{staffRoleLabel(user.role)}</small>
          </div>
          <button className="staff-logout" onClick={logout} title="Sair" aria-label="Sair">
            <LogOut />
          </button>
        </div>
      </aside>
      <main className="staff-main">
        <header className="staff-page-header">
          <nav className="staff-breadcrumb" aria-label="Você está em">
            <Home aria-hidden="true" />
            <span>Administração</span>
            <ChevronRight aria-hidden="true" />
            <strong>{staffTabLabel(tab)}</strong>
          </nav>
          <h1>{staffTabTitles[tab]}</h1>
        </header>
        {error && <div className="staff-alert error">{error}</div>}
        {initialDataLoading ? <StaffContentSkeleton cards={["campaigns", "coupons", "featured", "banners", "photos"].includes(tab)} /> : <>
        {tab === "orders" && (
          <section className="staff-panel staff-orders">
            <div className="staff-toolbar">
              <label className="staff-search">
                <Search aria-hidden="true" />
                <input
                  value={orderSearch}
                  onChange={(event) => setOrderSearch(event.target.value)}
                  placeholder="Buscar pedido ou cliente"
                  aria-label="Buscar pedido ou cliente"
                />
                {orderSearch && (
                  <button type="button" aria-label="Limpar busca" onClick={() => setOrderSearch("")}><X /></button>
                )}
              </label>
              <label className="staff-filter">
                <span>Período</span>
                <select value={orderPeriod} onChange={(event) => setOrderPeriod(event.target.value)}>
                  <option value="all">Todos os períodos</option>
                  <option value="today">Hoje</option>
                  <option value="7">Últimos 7 dias</option>
                  <option value="30">Últimos 30 dias</option>
                  <option value="90">Últimos 90 dias</option>
                </select>
              </label>
              <label className="staff-filter">
                <span>Status</span>
                <select value={orderStatusFilter} onChange={(event) => setOrderStatusFilter(event.target.value)}>
                  <option value="all">Todos os status</option>
                  {Object.entries(orderStatusLabels).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
            </div>
            {orders.length ? (
              <div className="staff-table staff-orders-table" role="table" aria-label="Pedidos">
                <div className="staff-table-head" role="row">
                  <span role="columnheader">Pedido</span>
                  <span role="columnheader">Cliente</span>
                  <span role="columnheader">Data e hora</span>
                  <span role="columnheader">Tipo</span>
                  <span role="columnheader" className="numeric">Total</span>
                  <span role="columnheader">Status</span>
                  <span aria-hidden="true" />
                </div>
                {filteredOrders.length ? (
                  filteredOrders.map((order) => (
                    <StaffOrderCard
                      key={order.id}
                      order={order}
                      loading={loading}
                      onLink={linkWinthorOrder}
                      onCancel={cancelStaffOrder}
                    />
                  ))
                ) : (
                  <div className="staff-empty compact">Nenhum pedido encontrado com esses filtros.</div>
                )}
              </div>
            ) : (
              <div className="staff-empty">
                Nenhum pedido recebido até agora.
              </div>
            )}
            {orders.length > 0 && (
              <footer className="staff-table-footer">
                {filteredOrders.length === orders.length
                  ? `${orders.length} ${orders.length === 1 ? "pedido" : "pedidos"}`
                  : `${filteredOrders.length} de ${orders.length} pedidos`}
              </footer>
            )}
          </section>
        )}
        {tab === "abandoned" && <section className="staff-panel abandoned-carts">
          <div className="staff-toolbar">
            <label className="staff-search">
              <Search aria-hidden="true" />
              <input
                value={abandonedSearch}
                onChange={(event) => setAbandonedSearch(event.target.value)}
                placeholder="Buscar cliente, código ou documento"
                aria-label="Buscar carrinho abandonado"
              />
              {abandonedSearch && <button type="button" aria-label="Limpar busca" onClick={() => setAbandonedSearch("")}><X /></button>}
            </label>
            <button type="button" className="staff-toolbar-button" onClick={() => loadAbandonedCarts().catch((requestError) => setError(requestError.message))}>
              <RefreshCw aria-hidden="true" /> Atualizar lista
            </button>
          </div>
          <p className="staff-panel-note">Carrinhos com itens sem alteração há pelo menos 1 dia. Os valores são estimados antes de eventuais descontos.</p>
          {!abandonedScopeConfigured && <div className="staff-alert warning">O administrador ainda não configurou seu código principal de televendas.</div>}
          {abandonedCarts.length > 0 && <div className="staff-table-head abandoned-head" role="row">
            <span>Cliente</span>
            <span>Valor estimado</span>
            <span>Abandonado há</span>
            <span aria-hidden="true" />
          </div>}
          {abandonedCarts.length && !filteredAbandonedCarts.length ? <div className="staff-empty compact">Nenhum carrinho encontrado com essa busca.</div> : null}
          {abandonedCarts.length ? filteredAbandonedCarts.map((cart) => {
            const expanded = expandedAbandonedCart === cart.customerId;
            const days = abandonedDays(cart.updatedAt);
            return <article className={`abandoned-card ${expanded ? "expanded" : ""}`} key={cart.customerId}>
              <button
                type="button"
                className="abandoned-summary"
                aria-expanded={expanded}
                onClick={() => setExpandedAbandonedCart(expanded ? null : cart.customerId)}
              >
                <span><b>Cliente {cart.customerCode ?? "sem código"}</b><strong>{cart.name}</strong></span>
                <span>{cart.subtotal == null ? "Preço indisponível" : money.format(cart.subtotal)}</span>
                <span>{days} {days === 1 ? "dia" : "dias"}</span>
                <ChevronRight aria-hidden="true" />
              </button>
              {expanded && <div className="abandoned-details">
                <div className="abandoned-updated">Última alteração em {formatBrasiliaDateTime(cart.updatedAt)}</div>
                <div className="abandoned-contact">
                  <span><b>Nome cadastral</b>{cart.legalName}</span>
                  <span><b>Documento</b>{formatDocument(cart.document)}</span>
                  {cart.customerCode && <span><b>Código do cliente</b>{cart.customerCode}</span>}
                  <span><b>Telefone</b><a href={`tel:+55${cart.phone}`}>{formatPhone(cart.phone)}</a></span>
                  <span><b>E-mail</b><a href={`mailto:${cart.email}`}>{cart.email}</a></span>
                  <span><b>Endereço</b>{[cart.addressLine, cart.addressNumber, cart.addressComplement, cart.neighborhood, cart.city, cart.state, cart.postalCode && formatPostalCode(cart.postalCode)].filter(Boolean).join(", ")}</span>
                </div>
                <div className="abandoned-items">{cart.items.map((item) => <div key={item.code}>
                  <img src={item.image} alt="" loading="lazy" />
                  <div><strong>{item.name}</strong><small>Cód. {item.code} · {item.quantity} unidades</small></div>
                  <b>{item.lineTotal == null ? "Sem preço" : money.format(item.lineTotal)}</b>
                </div>)}</div>
              </div>}
            </article>;
          }) : abandonedScopeConfigured && <div className="staff-empty">Nenhum carrinho abandonado no momento.</div>}
        </section>}
        {tab === "customers" && (
          <section className="staff-panel pending-customers">
            <div className="customer-section-heading">
              <div>
                <span className="eyebrow">AGUARDANDO ANÁLISE</span>
                <h2>Cadastros pendentes</h2>
              </div>
              <b>{pendingCustomers.length}</b>
            </div>
            {pendingCustomers.length ? (
              pendingCustomers.map((customer) => (
                <article key={customer.id} className="pending-customer-card">
                  <header>
                    <div className="pending-customer-avatar">
                      {(customer.tradeName || customer.legalName)
                        .slice(0, 1)
                        .toUpperCase()}
                    </div>
                    <div>
                      <span className="eyebrow">AGUARDANDO VALIDAÇÃO</span>
                      <h2>{titleCaseName(customer.tradeName || customer.legalName)}</h2>
                      <p>{titleCaseName(customer.legalName)}</p>
                    </div>
                    <span className="pending-date">
                      Cadastrado em
                      <br />
                      <strong>
                        {customer.createdAt
                          ? new Date(customer.createdAt).toLocaleString("pt-BR")
                          : "—"}
                      </strong>
                    </span>
                  </header>
                  <div className="pending-customer-data">
                    <p>
                      <b>CPF/CNPJ</b>
                      {formatDocument(customer.document)}
                    </p>
                    <p>
                      <b>Contato</b>
                      {customer.email}
                      <br />
                      {formatPhone(customer.phone)}
                    </p>
                    <p>
                      <b>Endereço</b>
                      {customer.addressLine}, {customer.addressNumber}
                      {customer.addressComplement
                        ? ` · ${customer.addressComplement}`
                        : ""}
                      <br />
                      {customer.neighborhood} · {customer.city}/{customer.state}
                      <br />
                      CEP {formatPostalCode(customer.postalCode)}
                    </p>
                  </div>
                  <footer>
                    <span>
                      Informe o código criado no cadastro comercial. Os dados
                      oficiais substituirão os dados provisórios.
                    </span>
                    <div className="pending-customer-actions">
                      <form
                        className="customer-approval-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const externalId = String(new FormData(event.currentTarget).get("externalId") || "");
                          openCustomerLink(customer, externalId);
                        }}
                      >
                        <input
                          name="externalId"
                          type="number"
                          min="1"
                          placeholder="Código do cliente"
                          required
                        />
                        <button className="primary-button">
                          <UserCheck /> Vincular e aprovar
                        </button>
                      </form>
                      {user?.role === "ADMIN" && <button type="button" className="banner-delete-button" disabled={loading} onClick={() => void deleteCustomer(customer)}><Trash2 /> Excluir cadastro</button>}
                    </div>
                  </footer>
                </article>
              ))
            ) : (
              <div className="staff-empty">
                <UserCheck />
                <h2>Nenhum cadastro pendente</h2>
                <p>Novos clientes aguardando validação aparecerão aqui.</p>
              </div>
            )}
          </section>
        )}
        {tab === "customers" && (
          <section className="staff-panel customer-directory">
            <header>
              <div>
                <span className="eyebrow">BASE DE CLIENTES</span>
                <h2>Localizar cliente</h2>
                <p>Pesquise por nome, razão social, documento, código, contato ou endereço.</p>
              </div>
              <label className="customer-search-field">
                <Search />
                <input
                  value={customerSearch}
                  onChange={(event) => setCustomerSearch(event.target.value)}
                  placeholder="Digite para buscar"
                />
                {customerSearchLoading && <LoaderCircle className="spin" />}
              </label>
            </header>

            {customerSearch.trim() ? (
              <div className="customer-directory-list">
                {customerSearchResults.length ? customerSearchResults.map((customer) => (
                  <article key={customer.id}>
                    <button type="button" onClick={() => openCustomerLink(customer, String(customer.externalId || ""))}>
                      <div>
                        <strong>{customer.tradeName || customer.legalName}</strong>
                        <small>{customer.legalName}</small>
                        <span>{formatDocument(customer.document)} · Código {customer.externalId ?? "—"} · {customer.city}/{customer.state}</span>
                      </div>
                      <Pencil />
                    </button>
                    {user.role === "ADMIN" && (
                      <button type="button" className="order-cancel-button" onClick={() => deleteCustomer(customer)}>
                        <Trash2 /> Excluir
                      </button>
                    )}
                  </article>
                )) : !customerSearchLoading && <div className="staff-empty compact">Nenhum cliente encontrado.</div>}
              </div>
            ) : (
              <div className="customer-directory-list">
                <h3>Últimos 5 clientes vinculados</h3>
                {approvedCustomers.length ? approvedCustomers.map((customer) => (
                  <article key={customer.id}>
                    <button type="button" onClick={() => openCustomerLink(customer, String(customer.externalId || ""))}>
                      <div>
                        <strong>{customer.tradeName || customer.legalName}</strong>
                        <small>{customer.legalName}</small>
                        <span>{formatDocument(customer.document)} · Código {customer.externalId ?? "—"} · Vinculado em {customer.approvedAt ? formatBrasiliaDateTime(customer.approvedAt) : "—"}</span>
                      </div>
                      <Pencil />
                    </button>
                    {user.role === "ADMIN" && (
                      <button type="button" className="order-cancel-button" onClick={() => deleteCustomer(customer)}>
                        <Trash2 /> Excluir
                      </button>
                    )}
                  </article>
                )) : <div className="staff-empty compact">Nenhum cliente vinculado ainda.</div>}
              </div>
            )}
          </section>
        )}
        {tab === "categories" && (
          <section className="category-manager">
            <aside className="category-manager-list">
              <form onSubmit={createCategory}>
                <input
                  name="name"
                  placeholder="Nova categoria"
                  required
                  minLength={2}
                  maxLength={80}
                />
                <button disabled={loading} aria-label="Criar categoria">
                  <Plus />
                </button>
              </form>
              <div>
                {categories.map((category) => (
                  <button
                    key={category.id}
                    className={
                      selectedCategoryId === category.id ? "active" : ""
                    }
                    onClick={() => selectCategory(category)}
                  >
                    <span>
                      <Tag />
                      <b>{category.name}</b>
                      <small>{category.productIds?.length || 0} produtos</small>
                    </span>
                    <i
                      role="button"
                      tabIndex={0}
                      aria-label={`Excluir ${category.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        deleteCategory(category);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") deleteCategory(category);
                      }}
                    >
                      <Trash2 />
                    </i>
                  </button>
                ))}
              </div>
            </aside>
            <div className="category-product-picker">
              {selectedCategory ? (
                <>
                  <div className="category-picker-heading">
                    <div>
                      <span className="eyebrow">EDITANDO CATEGORIA</span>
                      <h2>{selectedCategory.name}</h2>
                      <p>
                        Pesquise e marque todos os produtos que devem aparecer
                        nesta categoria.
                      </p>
                    </div>
                    <strong>{selectedProductIds.size} selecionados</strong>
                  </div>
                  <div className="category-product-filters">
                    <label>
                      <Search />
                      <input
                        value={productSearch}
                        onChange={(event) =>
                          setProductSearch(event.target.value)
                        }
                        placeholder="Nome, EAN, marca ou códigos separados por vírgula"
                      />
                    </label>
                    <select
                      value={supplierFilter}
                      onChange={(event) =>
                        setSupplierFilter(event.target.value)
                      }
                    >
                      <option value="">Todos os fornecedores</option>
                      {suppliers.map((supplier) => (
                        <option key={supplier.id} value={supplier.id}>
                          {supplier.name} ({supplier.productCount})
                        </option>
                      ))}
                    </select>
                    <button onClick={toggleVisibleProducts}>
                      <CheckSquare />{" "}
                      {filteredCatalogProducts.length &&
                      filteredCatalogProducts.every((product) =>
                        selectedProductIds.has(product.id),
                      )
                        ? "Desmarcar resultados"
                        : "Marcar resultados"}
                    </button>
                  </div>
                  <div className="category-results-summary">
                    <span>
                      {filteredCatalogProducts.length} produtos encontrados
                    </span>
                    <span>
                      A seleção é mantida ao trocar a busca ou fornecedor.
                    </span>
                  </div>
                  <div className="category-product-list">
                    {filteredCatalogProducts.map((product) => (
                      <label
                        key={product.id}
                        className={
                          selectedProductIds.has(product.id) ? "selected" : ""
                        }
                      >
                        <input
                          type="checkbox"
                          checked={selectedProductIds.has(product.id)}
                          onChange={() => toggleProduct(product.id)}
                        />
                        {product.image ? (
                          <img src={product.image} alt="" />
                        ) : (
                          <span className="category-no-image">
                            <ImageOff />
                          </span>
                        )}
                        <span>
                          <b>{product.name}</b>
                          <small>
                            Cód. {product.code} · {product.brand}
                          </small>
                          <small>
                            {product.package} · {product.unitsPerBox} un./caixa
                          </small>
                        </span>
                      </label>
                    ))}
                  </div>
                  <div className="category-save-bar">
                    <span>
                      {selectedProductIds.size} produtos nesta categoria
                    </span>
                    <button
                      className="primary-button"
                      onClick={saveCategoryProducts}
                      disabled={loading}
                    >
                      {loading ? (
                        <LoaderCircle className="spin" />
                      ) : (
                        <>
                          <Save /> Salvar categoria
                        </>
                      )}
                    </button>
                  </div>
                </>
              ) : (
                <div className="staff-empty">
                  Crie uma categoria para começar a selecionar produtos.
                </div>
              )}
            </div>
          </section>
        )}
        {tab === "campaigns" && <CampaignManager campaigns={campaigns} onChange={setCampaigns} products={catalogProducts} suppliers={suppliers} departments={catalogDepartments} />}
        {tab === "cashback" && user.role !== "MARKETING" && <CashbackManager products={catalogProducts} suppliers={suppliers} departments={catalogDepartments} />}
        {tab === "featured" && <FeaturedProductsManager products={catalogProducts} />}
        {tab === "coupons" && user.role !== "MARKETING" && (
          <CouponManager products={catalogProducts} suppliers={suppliers} departments={catalogDepartments} />
        )}
        {tab === "photos" && (
          <PhotoManager
            products={catalogProducts}
            suppliers={suppliers}
            onProductImage={(id, image) =>
              setCatalogProducts((current) =>
                current.map((p) => (p.id === id ? { ...p, image } : p)),
              )
            }
            onSupplierImage={(id, logo) =>
              setSuppliers((current) =>
                current.map((s) => (s.id === id ? { ...s, logo } : s)),
              )
            }
          />
        )}
        {tab === "banners" && (
          <section className="staff-panel banner-manager">
            <div className="staff-section-heading banner-manager-heading">
              <div>
                <h2>Banners cadastrados</h2>
                <span>
                  Clique em um banner para editar. A posição define a ordem
                  apenas entre banners do mesmo tipo.
                </span>
              </div>
              <button className="secondary-button" onClick={addBanner}>
                <Plus /> Adicionar banner
              </button>
            </div>
            <div className="banner-placement-filter" role="group" aria-label="Tipo de banner">
              <button type="button" className={bannerPlacementFilter === "hero" ? "active" : ""} aria-pressed={bannerPlacementFilter === "hero"} onClick={() => setBannerPlacementFilter("hero")}>Principais <span>{banners.filter((banner) => banner.placement === "hero").length}</span></button>
              <button type="button" className={bannerPlacementFilter === "catalog" ? "active" : ""} aria-pressed={bannerPlacementFilter === "catalog"} onClick={() => setBannerPlacementFilter("catalog")}>Entre produtos <span>{banners.filter((banner) => banner.placement === "catalog").length}</span></button>
            </div>
            <div className="banner-admin-grid">
              {banners.filter((banner) => banner.placement === bannerPlacementFilter).map((banner) => (
                <BannerCard
                  key={banner.id}
                  banner={banner}
                  onEdit={() => {
                    setError("");
                    setBannerError("");
                    setNotice("");
                    setEditingBanner({ ...banner });
                  }}
                />
              ))}
            </div>
            {!banners.some((banner) => banner.placement === bannerPlacementFilter) && <div className="staff-empty compact">Nenhum banner deste tipo cadastrado.</div>}
            {editingBanner && (
              <BannerEditorModal
                banner={editingBanner}
                departments={catalogDepartments}
                suppliers={suppliers}
                products={catalogProducts}
                campaigns={campaigns}
                loading={loading}
                error={bannerError}
                onChange={(values) => {
                  setBannerError("");
                  setEditingBanner((current) =>
                    current ? { ...current, ...values } : current,
                  );
                }}
                onClearError={() => setBannerError("")}
                onImage={selectBannerImage}
                onMobileImage={(file) => selectBannerImage(file, true)}
                onDelete={deleteBanner}
                onClose={() => {
                  setBannerError("");
                  setEditingBanner(null);
                }}
                onSave={saveBanner}
              />
            )}
          </section>
        )}
        {tab === "institutional" && <InstitutionalEditor />}
        {tab === "referrals" && ["ADMIN", "COMERCIAL"].includes(user.role) && <ReferralManager />}
        {tab === "users" && user.role === "ADMIN" && (
          <section className="users-admin">
            <form className="staff-form create-user-form" onSubmit={createUser}>
              <h2>
                <Plus /> Novo usuário
              </h2>
              <label>
                Nome
                <input name="name" required minLength={3} />
              </label>
              <label>
                E-mail
                <input name="email" type="email" required />
              </label>
              <label>
                Senha inicial
                <input name="password" type="password" minLength={8} required />
              </label>
              <label>
                Perfil
                <select name="role" value={newUserRole} onChange={(event) => setNewUserRole(event.target.value as StaffUser["role"])}>
                  <option value="COMERCIAL">Comercial</option>
                  <option value="MARKETING">Marketing</option>
                  <option value="TELEVENDAS">Televendas</option>
                  <option value="COBRANCA">Cobrança</option>
                  <option value="ADMIN">Administrador</option>
                </select>
              </label>
              {newUserRole === "TELEVENDAS" && <label>
                Código principal de televendas
                <input name="televendasCode" type="number" min="1" inputMode="numeric" required />
                <small>Usado para identificar os códigos secundários e a carteira de clientes dessa vendedora.</small>
              </label>}
              <button className="primary-button" disabled={loading}>
                Criar usuário
              </button>
            </form>
            <div className="staff-panel staff-user-list">
              <div className="staff-section-heading">
                <div>
                  <h2>Usuários cadastrados</h2>
                  <span>{users.length} {users.length === 1 ? "usuário" : "usuários"} com acesso à gestão.</span>
                </div>
              </div>
              {users.map((item) => (
                <article key={item.id} className={item.role === "TELEVENDAS" ? "televendas-user-card" : ""}>
                  <span>{item.name.slice(0, 1).toUpperCase()}</span>
                  <div>
                    <strong>{item.name}</strong>
                    <small>{item.email}</small>
                  </div>
                  <b className="staff-role-pill">{staffRoleLabel(item.role)}</b>
                  {item.role === "TELEVENDAS" && <form onSubmit={(event) => updateTelevendasCode(event, item.id)}>
                    <label>
                      Código principal
                      <input
                        name="televendasCode"
                        type="number"
                        min="1"
                        inputMode="numeric"
                        defaultValue={item.televendasCode ?? ""}
                        required
                      />
                    </label>
                    <button type="submit" className="secondary-button" disabled={loading}>Salvar código</button>
                  </form>}
                </article>
              ))}
            </div>
          </section>
        )}
        {tab === "settings" && (
          <section className="staff-settings">
            <form className="staff-form" onSubmit={changeStaffPassword}>
              <h2>
                <KeyRound /> Alterar senha
              </h2>
              <p>
                Atualize a senha utilizada para acessar a gestão do e-Commerce.
              </p>
              {user.authProvider !== "supabase" && (
                <label>
                  Senha atual
                  <input
                    name="currentPassword"
                    type="password"
                    autoComplete="current-password"
                    required
                  />
                </label>
              )}
              <label>
                Nova senha
                <input
                  name="newPassword"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
              </label>
              <label>
                Confirmar nova senha
                <input
                  name="confirmPassword"
                  type="password"
                  autoComplete="new-password"
                  minLength={8}
                  required
                />
              </label>
              <small>
                Use ao menos 8 caracteres, com maiúscula, minúscula e número.
              </small>
              <button className="primary-button" disabled={loading}>
                {loading ? (
                  <LoaderCircle className="spin" />
                ) : (
                  <>
                    <Save /> Salvar nova senha
                  </>
                )}
              </button>
            </form>
          </section>
        )}
        </>}
      </main>
      {customerLinkDialog && (
        <div className="overlay modal-overlay customer-link-overlay" role="dialog" aria-modal="true" aria-labelledby="customer-link-title">
          <section className="customer-link-modal">
            <header>
              <div>
                <span className="eyebrow">GESTÃO DE CLIENTES</span>
                <h2 id="customer-link-title">
                  {customerLinkDialog.customer.registrationStatus === "approved" ? "Corrigir vínculo" : "Vincular e aprovar"}
                </h2>
                <p>{customerLinkDialog.customer.tradeName || customerLinkDialog.customer.legalName}</p>
              </div>
              <button type="button" aria-label="Fechar" onClick={() => setCustomerLinkDialog(null)}><X /></button>
            </header>
            <div className="customer-link-body">
              <form className="customer-link-lookup" onSubmit={previewCustomerLink}>
                <label>
                  Código do cliente no cadastro comercial
                  <span>
                    <input
                      inputMode="numeric"
                      value={customerLinkDialog.externalId}
                      onChange={(event) => setCustomerLinkDialog((current) => current ? {
                        ...current,
                        externalId: event.target.value.replace(/\D/g, "").slice(0, 12),
                        preview: null,
                        error: "",
                      } : null)}
                      placeholder="Digite o código"
                      autoFocus
                      required
                    />
                    <button className="secondary-button" disabled={customerLinkDialog.loading}>
                      {customerLinkDialog.loading && !customerLinkDialog.preview ? <LoaderCircle className="spin" /> : <Search />}
                      Consultar
                    </button>
                  </span>
                </label>
              </form>
              {customerLinkDialog.error && <div className="customer-link-error">{customerLinkDialog.error}</div>}
              {customerLinkDialog.preview && (
                <div className="customer-link-preview">
                  <h3>Você está vinculando este cliente a:</h3>
                  <div className="customer-link-grid">
                    <span><small>Código</small><strong>{customerLinkDialog.preview.code}</strong></span>
                    <span><small>Nome</small><strong>{customerLinkDialog.preview.tradeName || customerLinkDialog.preview.name}</strong></span>
                    <span><small>Razão social / nome cadastral</small><strong>{customerLinkDialog.preview.name}</strong></span>
                    <span><small>CPF/CNPJ</small><strong>{formatDocument(customerLinkDialog.preview.document)}</strong></span>
                    <span><small>E-mail</small><strong>{customerLinkDialog.preview.email}</strong></span>
                    <span><small>Telefone</small><strong>{formatPhone(customerLinkDialog.preview.phone) || "—"}</strong></span>
                    <span className="wide"><small>Endereço</small><strong>{[
                      customerLinkDialog.preview.addressLine,
                      customerLinkDialog.preview.addressNumber,
                      customerLinkDialog.preview.addressComplement,
                      customerLinkDialog.preview.neighborhood,
                      customerLinkDialog.preview.city && `${customerLinkDialog.preview.city}/${customerLinkDialog.preview.state}`,
                      customerLinkDialog.preview.postalCode && `CEP ${formatPostalCode(customerLinkDialog.preview.postalCode)}`,
                    ].filter(Boolean).join(", ") || "—"}</strong></span>
                    <span><small>Limite de crédito</small><strong>{money.format(customerLinkDialog.preview.creditLimit || 0)}</strong></span>
                    <span><small>Situação comercial</small><strong className={customerLinkDialog.preview.blocked ? "blocked" : "available"}>{customerLinkDialog.preview.blocked ? "Bloqueado" : "Liberado"}</strong></span>
                  </div>
                  <p>Após a confirmação, os dados oficiais acima substituirão os dados provisórios do cadastro.</p>
                </div>
              )}
            </div>
            <footer>
              <button type="button" className="secondary-button" onClick={() => setCustomerLinkDialog(null)} disabled={customerLinkDialog.loading}>Cancelar</button>
              <button type="button" className="primary-button" onClick={confirmCustomerLink} disabled={!customerLinkDialog.preview || customerLinkDialog.loading}>
                {customerLinkDialog.loading && customerLinkDialog.preview ? <LoaderCircle className="spin" /> : <UserCheck />}
                Confirmar vínculo
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}

type StaffRole = StaffUser["role"];

const staffNavGroups: {
  label: string;
  items: { tab: Tab; label: string; icon: typeof PackageCheck; roles: StaffRole[] }[];
}[] = [
  {
    label: "Operação",
    items: [
      { tab: "orders", label: "Pedidos", icon: PackageCheck, roles: ["ADMIN", "COMERCIAL"] },
      { tab: "customers", label: "Clientes", icon: UserCheck, roles: ["ADMIN", "COMERCIAL", "COBRANCA"] },
      { tab: "abandoned", label: "Carrinhos abandonados", icon: ShoppingCart, roles: ["ADMIN", "TELEVENDAS"] },
    ],
  },
  {
    label: "Comercial",
    items: [
      { tab: "coupons", label: "Cupons", icon: BadgePercent, roles: ["ADMIN", "COMERCIAL"] },
      { tab: "campaigns", label: "Clube de Ofertas", icon: Tag, roles: ["ADMIN", "COMERCIAL", "MARKETING"] },
      { tab: "cashback", label: "Cashback", icon: BadgePercent, roles: ["ADMIN", "COMERCIAL"] },
      { tab: "referrals", label: "Indicação", icon: Handshake, roles: ["ADMIN", "COMERCIAL"] },
    ],
  },
  {
    label: "Conteúdo",
    items: [
      { tab: "photos", label: "Fotos", icon: Camera, roles: ["ADMIN", "COMERCIAL", "MARKETING"] },
      { tab: "featured", label: "Produtos em destaque", icon: Star, roles: ["ADMIN", "COMERCIAL", "MARKETING"] },
      { tab: "banners", label: "Banners", icon: ImagePlus, roles: ["ADMIN", "COMERCIAL", "MARKETING"] },
      { tab: "institutional", label: "Institucional", icon: Building2, roles: ["ADMIN", "COMERCIAL", "MARKETING"] },
    ],
  },
  {
    label: "Administração",
    items: [
      { tab: "users", label: "Usuários", icon: Users, roles: ["ADMIN"] },
      { tab: "settings", label: "Configurações", icon: KeyRound, roles: ["ADMIN", "COMERCIAL", "MARKETING", "TELEVENDAS"] },
    ],
  },
];

const staffTabTitles: Record<Tab, string> = {
  orders: "Pedidos do e-commerce",
  abandoned: "Carrinhos abandonados",
  customers: "Clientes",
  campaigns: "Clube de Ofertas",
  cashback: "Cashback",
  coupons: "Cupons de desconto",
  categories: "Categorias de produtos",
  photos: "Fotos do catálogo",
  featured: "Produtos em destaque",
  banners: "Banners da loja",
  institutional: "Conteúdo institucional",
  users: "Usuários internos",
  referrals: "Vendas por indicação",
  settings: "Configurações da conta",
};

function staffTabLabel(tab: Tab) {
  for (const group of staffNavGroups) {
    const item = group.items.find((entry) => entry.tab === tab);
    if (item) return item.label;
  }
  return staffTabTitles[tab];
}

function staffRoleLabel(role: StaffRole) {
  return role === "ADMIN"
    ? "Administrador"
    : role === "MARKETING"
      ? "Marketing"
      : role === "TELEVENDAS"
        ? "Televendas"
        : role === "COBRANCA"
          ? "Cobrança"
          : "Comercial";
}

function userInitials(name: string) {
  const parts = name.normalize("NFD").replace(/\p{M}/gu, "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  const first = parts[0][0];
  const last = parts.length > 1 ? parts[parts.length - 1][0] : parts[0][1] || "";
  return `${first}${last}`.toUpperCase();
}

function sellerReasonLabel(reason?: string) {
  return ({
    customer: "vendedor 1 do cliente",
    preferred: "vendedor indicado",
    preferred_invalid: "indicação inválida no envio; vendedor padrão",
    no_customer_seller: "cliente sem vendedor 1; vendedor padrão",
    customer_seller_inactive: "vendedor 1 bloqueado; vendedor padrão",
    seller_refused: "vendedor recusado pelo WinThor; vendedor padrão",
  } as Record<string, string>)[reason || ""] || "";
}

function StaffOrderCard({
  order,
  loading,
  onLink,
  onCancel,
}: {
  order: Order;
  loading: boolean;
  onLink: (event: React.FormEvent<HTMLFormElement>, order: Order) => void;
  onCancel: (order: Order) => void;
}) {
  return (
    <details className="staff-order" role="row">
      <summary>
        <span className="staff-cell order-number-cell" data-label="Pedido">
          <strong>{order.number}</strong>
          {order.winthorOrderNumber && <small>NUMPED {order.winthorOrderNumber}</small>}
        </span>
        <span className="staff-cell order-customer-cell" data-label="Cliente">
          <strong>{order.customer.tradeName || order.customer.legalName}</strong>
          <small>{formatDocument(order.customer.document)}</small>
        </span>
        <span className="staff-cell" data-label="Data e hora">
          {formatBrasiliaDateTime(order.createdAt)}
        </span>
        <span className="staff-cell" data-label="Tipo">
          {order.isBonus ? <em className="order-bonus-tag">Bonificação</em> : "Venda"}
        </span>
        <span className="staff-cell numeric order-total-cell" data-label="Total">
          {money.format(order.total)}
        </span>
        <span className="staff-cell" data-label="Status">
          <b className={`order-status ${order.status}`}>
            {orderStatusLabel(order.status)}
          </b>
        </span>
        <ChevronRight className="staff-row-chevron" aria-hidden="true" />
      </summary>
      <div className="staff-order-body">
      <OrderProgress order={order} />
      <div className="order-detail-grid">
        <p>
          <b>Cliente</b>
          {formatDocument(order.customer.document)}
          <br />
          {order.customer.email}
          <br />
          {formatPhone(order.customer.phone)}
          {order.customer.externalId != null && <><br />CODCLI {order.customer.externalId}</>}
        </p>
        <p>
          <b>Pagamento</b>
          {[order.chargingLabel, paymentLabel(order.paymentPlan)].filter(Boolean).join(" · ")}
          <br />
          {order.referral && (
            <>
              <b>Indicação</b>
              OMEGA-{order.referral.sellerCode} · {order.referral.sellerName}
            </>
          )}
          {order.sellerCode != null && (
            <>
              <b>Vendedor no WinThor</b>
              {order.sellerCode}
              {sellerReasonLabel(order.sellerReason) && ` · ${sellerReasonLabel(order.sellerReason)}`}
            </>
          )}
          <b>Status para o cliente</b>
          {orderStatusLabel(order.status)}
          {order.deliveryDate && order.status !== "cancelled" && (
            <>
              <b>Previsão de entrega</b>
              {formatDeliveryDate(order.deliveryDate)}
            </>
          )}
          {order.winthorStatusLabel && (
            <>
              <b>Status interno do pedido</b>
              {order.winthorStatusLabel}
              {order.winthorStatusCode && ` (${order.winthorStatusCode})`}
            </>
          )}
          {order.statusUpdatedAt && (
            <small>
              Consultado em{" "}
              {new Date(order.statusUpdatedAt).toLocaleString("pt-BR")}
            </small>
          )}
        </p>
        {order.status === "cancelled" ? (
          <div className="winthor-order-box">
            <b>Pedido cancelado</b>
            <small>
              {order.cancelledAt
                ? `Cancelado em ${formatBrasiliaDateTime(order.cancelledAt)}`
                : "Cancelado"}
            </small>
          </div>
        ) : (
          <div className="winthor-order-box">
            <b>Liberação do pedido</b>
            {order.sendStatus === "sending" && (
              <small className="winthor-send-info">
                <LoaderCircle className="spin" /> Enviando ao WinThor...
              </small>
            )}
            {order.sendStatus === "error" && order.sendError && (
              <small className="winthor-send-error">
                O envio automático ao WinThor falhou: {order.sendError}{" "}
                {order.sendRetryAt
                  ? "Uma nova tentativa será feita automaticamente. Antes de digitar o pedido manualmente, confira se ele já existe no WinThor."
                  : "Confira se o pedido já existe no WinThor antes de digitá-lo manualmente e informar o NUMPED abaixo."}
              </small>
            )}
            {order.sendStatus === "sent" ? (
              <small className="winthor-send-info">
                <ClipboardCheck /> Integrado automaticamente ao WinThor.
              </small>
            ) : (
            <form onSubmit={(event) => onLink(event, order)}>
              <input
                name="winthorOrderNumber"
                inputMode="numeric"
                pattern="[0-9]+"
                defaultValue={order.winthorOrderNumber ?? ""}
                placeholder="Informe o NUMPED"
                required
              />
              <button disabled={loading}>
                {loading ? (
                  <LoaderCircle className="spin" />
                ) : (
                  <>
                    <ClipboardCheck />{" "}
                    {order.winthorOrderNumber
                      ? "Atualizar NUMPED"
                      : "Liberar pedido"}
                  </>
                )}
              </button>
            </form>
            )}
            {order.winthorOrderNumber && (
              <small>
                NUMPED {order.winthorOrderNumber}
                {order.enteredBy ? ` · por ${order.enteredBy}` : ""}
                {order.enteredAt
                  ? ` em ${new Date(order.enteredAt).toLocaleString("pt-BR")}`
                  : ""}
              </small>
            )}
            {order.canCancel && (
              <button
                type="button"
                className="order-cancel-button"
                disabled={loading}
                onClick={() => onCancel(order)}
              >
                <CircleX /> Cancelar pedido
              </button>
            )}
          </div>
        )}
        {order.notes && (
          <p>
            <b>Observações</b>
            {order.notes}
          </p>
        )}
      </div>
      <div className="order-lines">
        {order.items.map((item) => (
          <div key={item.id}>
            <span className="order-product">
              <span className="order-product-thumb">
                {item.image ? (
                  <img src={item.image} alt="" />
                ) : (
                  <PackageCheck />
                )}
              </span>
              <span>
                {item.code} · {item.name}{item.isGift ? ' · Brinde' : ''}
              </span>
            </span>
            <span>
              {item.units} {item.units === 1 ? "unidade" : "unidades"}
            </span>
            <span>Unitário: {money.format(item.unitPrice)}</span>
            <strong>Subtotal: {money.format(item.lineTotal)}</strong>
          </div>
        ))}
      </div>
      {order.coupon && <p className="order-coupon-summary"><BadgePercent size={17} /><span>Cupom <strong>{order.coupon.code}</strong> · {order.coupon.description}</span><b>- {money.format(order.coupon.discountAmount)}</b></p>}
      {Boolean(order.cashbackUsed) && <p className="order-cashback-note">Cashback usado: {money.format(order.cashbackUsed || 0)}</p>}
      {Boolean(order.cashbackEarned) && <p className="order-cashback-note">Cashback previsto ou confirmado: {money.format(order.cashbackEarned || 0)}</p>}
      </div>
    </details>
  );
}

function BannerCard({
  banner,
  onEdit,
}: {
  banner: Banner;
  onEdit: () => void;
}) {
  const now = Date.now();
  const expired = banner.active && Boolean(banner.endsAt) && new Date(banner.endsAt!).getTime() <= now;
  const scheduled = banner.active && !expired && Boolean(banner.startsAt) && new Date(banner.startsAt!).getTime() > now;
  const status = !banner.active ? "Inativo" : expired ? "Encerrado" : scheduled ? "Agendado" : "Ativo";
  return (
    <button type="button" className="banner-card" onClick={onEdit}>
      <span className="banner-summary-image">
        {banner.imageUrl ? (
          <img src={banner.imageUrl} alt={banner.altText} />
        ) : (
          <span>
            <ImagePlus />
          </span>
        )}
      </span>
      <span className="banner-summary-text">
        <strong>{banner.title || "Novo banner"}</strong>
        <small>
          {banner.placement === "hero"
            ? "Banner principal"
            : "Banner entre produtos"}{" "}
          · posição {banner.position}
        </small>
        <small>{bannerDestinationLabels[banner.destinationType]}</small>
      </span>
      <span
        className={`banner-summary-status ${status === "Ativo" ? "active" : ""}`}
      >
        {status}
      </span>
      <Pencil className="banner-card-edit" />
    </button>
  );
}

function BannerEditorModal({
  banner,
  departments,
  suppliers,
  products,
  campaigns,
  loading,
  error,
  onChange,
  onClearError,
  onImage,
  onMobileImage,
  onDelete,
  onClose,
  onSave,
}: {
  banner: Banner;
  departments: CatalogDepartment[];
  suppliers: CatalogSupplier[];
  products: StaffCatalogProduct[];
  campaigns: DiscountCampaign[];
  loading: boolean;
  error: string;
  onChange: (values: Partial<Banner>) => void;
  onClearError: () => void;
  onImage: (file?: File) => void;
  onMobileImage: (file?: File) => void;
  onDelete: (banner: Banner) => void;
  onClose: () => void;
  onSave: (banner: Banner) => void;
}) {
  const modalRef = useRef<HTMLElement>(null);
  const [destinationSearch, setDestinationSearch] = useState("");
  const search = normalizeSearch(destinationSearch.trim());
  const sectionOptions = departments.flatMap((department) =>
    department.sections
      .filter((section) => section.code > 0)
      .map((section) => ({ ...section, departmentName: department.name })),
  );
  const filteredSections = sectionOptions.filter(
    (section) =>
      !search ||
      normalizeSearch(
        `${section.name} ${section.departmentName} ${section.code}`,
      ).includes(search),
  );
  const filteredSuppliers = suppliers.filter(
    (supplier) =>
      !search ||
      normalizeSearch(`${supplier.name} ${supplier.id}`).includes(search),
  );
  const filteredProducts = products.filter(
    (product) =>
      !search ||
      normalizeSearch(
        `${product.name} ${product.brand} ${product.code}`,
      ).includes(search),
  );
  const filteredCampaigns = campaigns.filter(
    (campaign) =>
      !search ||
      normalizeSearch(`${campaign.description} ${campaign.code}`).includes(
        search,
      ),
  );
  const selectedDestinationCodes = new Set(banner.destinationValues);
  const selectedFirst = <T extends { code?: number; id?: number }>(items: T[]) =>
    [...items].sort((a, b) => Number(selectedDestinationCodes.has(b.code ?? b.id ?? -1)) - Number(selectedDestinationCodes.has(a.code ?? a.id ?? -1)));
  const showSelected = (code: number) => selectedDestinationCodes.has(code);
  const displayedSections = selectedFirst(sectionOptions.filter((item) => showSelected(item.code) || filteredSections.includes(item)));
  const displayedSuppliers = selectedFirst(suppliers.filter((item) => showSelected(item.id) || filteredSuppliers.includes(item)));
  const displayedProducts = selectedFirst(products.filter((item) => showSelected(item.code) || filteredProducts.includes(item)));
  const displayedCampaigns = selectedFirst(campaigns.filter((item) => showSelected(item.code) || filteredCampaigns.includes(item)));
  const availableDestinationCodes = new Set(banner.destinationType === 'sections' ? sectionOptions.map((item) => item.code)
    : banner.destinationType === 'suppliers' ? suppliers.map((item) => item.id)
      : banner.destinationType === 'products' ? products.map((item) => item.code) : campaigns.map((item) => item.code));
  const unavailableDestinations = banner.destinationValues.filter((code) => !availableDestinationCodes.has(code));
  const filteredDestinationCodes = banner.destinationType === "sections"
    ? filteredSections.map((section) => section.code)
    : banner.destinationType === "suppliers"
      ? filteredSuppliers.map((supplier) => supplier.id)
      : banner.destinationType === "products"
        ? filteredProducts.map((product) => product.code)
        : [];
  const uniqueFilteredCodes = [...new Set(filteredDestinationCodes)];
  const allFilteredDestinationsSelected = uniqueFilteredCodes.length > 0 &&
    uniqueFilteredCodes.every((code) => selectedDestinationCodes.has(code));
  const toggleFilteredDestinations = () => {
    if (!uniqueFilteredCodes.length) return;
    const filtered = new Set(uniqueFilteredCodes);
    onChange({
      destinationValues: allFilteredDestinationsSelected
        ? banner.destinationValues.filter((code) => !filtered.has(code))
        : [...new Set([...banner.destinationValues, ...uniqueFilteredCodes])],
    });
  };
  const destinationIsValid =
    !banner.active ||
    banner.destinationType === "navigation" ||
    (banner.destinationType === "campaigns"
      ? banner.destinationValues.length === 1
      : banner.destinationValues.length > 0);
  const toggleDestination = (code: number) =>
    onChange({
      destinationValues:
        banner.destinationType === "campaigns"
          ? banner.destinationValues.includes(code)
            ? []
            : [code]
          : banner.destinationValues.includes(code)
            ? banner.destinationValues.filter((value) => value !== code)
            : [...banner.destinationValues, code],
    });
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !loading) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [loading, onClose]);
  useEffect(() => {
    if (error) modalRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [error]);

  return (
    <div
      className="banner-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !loading) onClose();
      }}
    >
      <section
        ref={modalRef}
        className="banner-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="banner-modal-title"
      >
        <header className="banner-modal-header">
          <div>
            <span className="eyebrow">GESTÃO DE BANNERS</span>
            <h2 id="banner-modal-title">
              {banner.id > 0 ? "Editar banner" : "Novo banner"}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            aria-label="Fechar"
          >
            <X />
          </button>
        </header>
        <form
          className="staff-form banner-form-fields"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(banner);
          }}
        >
          {(banner.imageUrl || banner.mobileImageUrl) && (
            <div className="banner-modal-previews">
              {banner.imageUrl && <div><span>Desktop</span><div className="banner-modal-preview"><img src={banner.imageUrl} alt={banner.altText} /></div></div>}
              {(banner.mobileImageUrl || banner.imageUrl) && <div><span>Mobile</span><div className="banner-modal-preview mobile"><img src={banner.mobileImageUrl || banner.imageUrl} alt={banner.altText} /></div></div>}
            </div>
          )}
          {error && (
            <div
              className="staff-alert error"
              role="alert"
              aria-live="assertive"
            >
              {error}
            </div>
          )}
          <div className="banner-form-grid">
            <label>
              Tipo
              <select
                value={banner.placement}
                onChange={(event) =>
                  onChange({
                    placement: event.target.value as Banner["placement"],
                  })
                }
              >
                <option value="hero">Banner principal</option>
                <option value="catalog">Banner entre produtos</option>
              </select>
            </label>
            <label>
              Posição <small>Ordem entre banners deste mesmo tipo</small>
              <input
                type="number"
                min="0"
                max="1000"
                value={banner.position}
                onChange={(event) =>
                  onChange({ position: Number(event.target.value) })
                }
                required
              />
            </label>
          </div>
          <label>
            Tipo de destino
            <select
              value={banner.destinationType}
              onChange={(event) => {
                const destinationType = event.target
                  .value as Banner["destinationType"];
                setDestinationSearch("");
                onChange({
                  destinationType,
                  destinationValues: [],
                  sectionCode: null,
                });
              }}
            >
              {Object.entries(bannerDestinationLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {banner.destinationType === "navigation" && (
            <label>
              Página do e-commerce
              <select
                value={banner.navigationPath}
                onChange={(event) =>
                  onChange({ navigationPath: event.target.value })
                }
              >
                {bannerNavigationOptions.map(([path, label]) => (
                  <option value={path} key={path}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {banner.destinationType !== "navigation" && (
            <fieldset className="banner-destination-picker">
              <legend>
                {bannerDestinationLabels[banner.destinationType]}{" "}
                <small>
                  {banner.destinationType === "campaigns"
                    ? "Selecione uma campanha"
                    : "Selecione um ou mais itens"}
                </small>
              </legend>
              <label className="banner-picker-search">
                <Search />
                <input
                  value={destinationSearch}
                  onChange={(event) => {
                    onClearError();
                    setDestinationSearch(event.target.value);
                  }}
                  placeholder={
                    banner.destinationType === "products"
                      ? "Buscar por nome, código ou fornecedor"
                      : "Buscar por nome ou código"
                  }
                />
              </label>
              {banner.destinationType !== "campaigns" && (
                <div className="banner-picker-toolbar">
                  <button type="button" className="picker-select-all" onClick={toggleFilteredDestinations} disabled={!uniqueFilteredCodes.length}>
                    {allFilteredDestinationsSelected ? "Desmarcar resultados" : "Selecionar todos os resultados"} <small>({uniqueFilteredCodes.length})</small>
                  </button>
                </div>
              )}
              <div>
                {unavailableDestinations.map((code) => (
                  <label key={`missing-${code}`} className="banner-missing-option">
                    <input type="checkbox" checked onChange={() => toggleDestination(code)} />
                    <span><b>Código {code}</b><small>Não disponível no catálogo · desmarque para remover</small></span>
                  </label>
                ))}
                {banner.destinationType === "sections" &&
                  displayedSections.map((section) => (
                    <label key={`${section.departmentName}-${section.code}`}>
                      <input
                        type="checkbox"
                        checked={banner.destinationValues.includes(
                          section.code,
                        )}
                        onChange={() => toggleDestination(section.code)}
                      />
                      <span>
                        <b>{formatCatalogName(section.name)}</b>
                        <small>
                          {formatCatalogName(section.departmentName)} · cód.{" "}
                          {section.code}
                        </small>
                      </span>
                    </label>
                  ))}
                {banner.destinationType === "suppliers" &&
                  displayedSuppliers.map((supplier) => (
                    <label key={supplier.id}>
                      <input
                        type="checkbox"
                        checked={banner.destinationValues.includes(supplier.id)}
                        onChange={() => toggleDestination(supplier.id)}
                      />
                      <span>
                        <b>{formatCatalogName(supplier.name)}</b>
                        <small>
                          Cód. {supplier.id} · {supplier.productCount} produtos
                        </small>
                      </span>
                    </label>
                  ))}
                {banner.destinationType === "products" &&
                  displayedProducts.slice(0, Math.max(250, banner.destinationValues.length)).map((product) => (
                    <label key={product.id} className="banner-product-option">
                      <input
                        type="checkbox"
                        checked={banner.destinationValues.includes(
                          product.code,
                        )}
                        onChange={() => toggleDestination(product.code)}
                      />
                      {product.image ? (
                        <img src={product.image} alt="" />
                      ) : (
                        <span className="banner-product-placeholder">
                          <ImageOff />
                        </span>
                      )}
                      <span>
                        <b>{product.name}</b>
                        <small>
                          Cód. {product.code} ·{" "}
                          {formatCatalogName(product.brand)}
                        </small>
                      </span>
                    </label>
                  ))}
                {banner.destinationType === "campaigns" &&
                  displayedCampaigns.map((campaign) => (
                    <label key={campaign.code}>
                      <input
                        type="radio"
                        name="banner-campaign"
                        checked={banner.destinationValues.includes(
                          campaign.code,
                        )}
                        onChange={() => toggleDestination(campaign.code)}
                      />
                      <span>
                        <b>{campaign.description}</b>
                        <small>
                          Campanha #{campaign.code} · {campaign.products.length}{" "}
                          produtos
                        </small>
                      </span>
                    </label>
                  ))}
              </div>
              <small className="banner-picker-summary">
                {banner.destinationValues.length} selecionado(s)
                {banner.destinationType === "products" &&
                filteredProducts.length > 250
                  ? ` · exibindo 250 de ${filteredProducts.length} resultados; a seleção em lote inclui todos`
                  : ""}
              </small>
            </fieldset>
          )}
          {!destinationIsValid && (
            <span className="banner-destination-error">
              Selecione ou informe pelo menos um destino.
            </span>
          )}
          <label>
            Título
            <input
              value={banner.title}
              onChange={(event) => onChange({ title: event.target.value })}
              required
              minLength={2}
              maxLength={160}
            />
          </label>
          <label>
            Texto alternativo{" "}
            <small>
              Este texto será o título da página quando o cliente entrar pelo
              banner.
            </small>
            <input
              value={banner.altText}
              onChange={(event) => onChange({ altText: event.target.value })}
              required
              minLength={3}
              maxLength={240}
            />
          </label>
          <div className="staff-form-row banner-schedule">
            <label>
              Início opcional <small>Data e hora de Brasília</small>
              <input
                type="datetime-local"
                value={toBrasiliaInput(banner.startsAt)}
                onChange={(event) =>
                  onChange({ startsAt: fromBrasiliaInput(event.target.value) })
                }
              />
            </label>
            <label>
              Encerramento opcional <small>Sem data, não expira</small>
              <input
                type="datetime-local"
                value={toBrasiliaInput(banner.endsAt)}
                onChange={(event) =>
                  onChange({ endsAt: fromBrasiliaInput(event.target.value) })
                }
              />
            </label>
          </div>
          <div className="banner-size-guide">
            <ImagePlus />
            <div>
              <b>
                {banner.placement === "hero"
                  ? "Desktop: 1920 × 640 px (3:1)"
                  : "Desktop: 1920 × 320 px (6:1)"}
              </b>
              <span>
                Mobile: 1200 × 600 px (2:1). {banner.placement === "hero"
                  ? "O banner principal também aceita GIF animado."
                  : "Use PNG, JPG ou WEBP."}{" "}
                Imagens maiores funcionam normalmente quando mantêm a mesma
                proporção. Mantenha textos importantes afastados das bordas.
              </span>
            </div>
          </div>
          <label>
            Imagem para desktop{" "}
            <small>
              {banner.id > 0
                ? `Selecione apenas se quiser substituir a atual${banner.placement === "hero" ? " · GIF aceito" : ""} · máximo 10 MB`
                : `${banner.placement === "hero" ? "PNG, JPG, WEBP ou GIF" : "PNG, JPG ou WEBP"} · máximo 10 MB`}
            </small>
            <input
              type="file"
              accept={
                banner.placement === "hero"
                  ? "image/png,image/jpeg,image/webp,image/gif"
                  : "image/png,image/jpeg,image/webp"
              }
              onChange={(event) => onImage(event.target.files?.[0])}
            />
          </label>
          <label>
            Imagem para mobile{" "}
            <small>
              {banner.id > 0
                ? `Opcional · selecione apenas se quiser substituir a atual${banner.placement === "hero" ? " · GIF aceito" : ""} · proporção 2:1 · máximo 10 MB`
                : `Opcional · ${banner.placement === "hero" ? "PNG, JPG, WEBP ou GIF" : "PNG, JPG ou WEBP"} · proporção 2:1 · máximo 10 MB · sem esta imagem, será usada a versão desktop`}
            </small>
            <input
              type="file"
              accept={banner.placement === "hero" ? "image/png,image/jpeg,image/webp,image/gif" : "image/png,image/jpeg,image/webp"}
              onChange={(event) => onMobileImage(event.target.files?.[0])}
            />
          </label>
          <label className="staff-check">
            <input
              type="checkbox"
              checked={banner.active}
              onChange={(event) => onChange({ active: event.target.checked })}
            />{" "}
            Exibir na loja
          </label>
          <footer className="banner-modal-actions">
            <button
              className="banner-delete-button"
              type="button"
              onClick={() => onDelete(banner)}
              disabled={loading}
            >
              <Trash2 /> Excluir
            </button>
            <span />
            <button
              className="secondary-button"
              type="button"
              onClick={onClose}
              disabled={loading}
            >
              Cancelar
            </button>
            <button
              className="primary-button"
              disabled={loading || !destinationIsValid}
            >
              {loading ? (
                <LoaderCircle className="spin" />
              ) : (
                <>
                  <Save /> Salvar banner
                </>
              )}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
