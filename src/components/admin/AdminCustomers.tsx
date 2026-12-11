import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Pencil, Search, Trash2, X, Save, Info, MapPin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import {
  fetchCustomers, createCustomer, updateCustomer, deleteCustomer, fetchDistricts, createDistrict, fetchAgencies, lookupDni,
  Customer, CustomerInput, DeliveryType, DeliveryMode,
} from "@/lib/api";
import { PERU_DEPARTMENTS, PERU_LOCATIONS, isLimaMetroProvince } from "@/lib/peru-locations";
import { errorLabelClass, errorInputClass, cn } from "@/lib/utils";
import AgencyPicker from "@/components/AgencyPicker";
import Pagination from "@/components/admin/Pagination";
import { useDeliveryTypeLabel } from "@/hooks/useDeliveryTypeLabel";

const PAGE_SIZE = 20;

const matchesCustomer = (customer: Customer, query: string) => {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    String(customer.id), customer.documentNumber, customer.firstName, customer.paternalSurname,
    customer.maternalSurname, customer.mobile, customer.district, customer.province, customer.department,
    // También calza por los datos de quién recepciona, por si lo que se
    // busca es esa persona y no el titular de la cuenta.
    customer.receiverDocumentNumber, customer.receiverFirstName, customer.receiverPaternalSurname,
    customer.receiverMaternalSurname, customer.receiverMobile,
  ].some((field) => (field ?? "").toLowerCase().includes(q));
};

const DOCUMENT_TYPES = ["DNI", "Carné de Extranjería", "Pasaporte", "RUC"];
const DELIVERY_TYPES: DeliveryType[] = ["Shalom", "Motorizado Express", "Motorizado Delivery", "Motorizado Cliente", "Olva", "Marvisur"];
// Los motorizados propios solo reparten en Lima o Callao (misma área
// metropolitana); en el resto del país solo hay envío por agencia
// (Shalom/Olva/Marvisur).
const LIMA_ONLY_DELIVERY_TYPES: DeliveryType[] = ["Motorizado Express", "Motorizado Delivery", "Motorizado Cliente"];
const DELIVERY_MODE_REQUIRED: DeliveryType[] = ["Shalom", "Olva"];
const DELIVERY_MODES: DeliveryMode[] = ["Terrestre", "Aéreo"];
// Solo Shalom tiene sedes cargadas por ahora.
const AGENCY_REQUIRED: DeliveryType[] = ["Shalom"];
// Los tipos "motorizado" reparten a domicilio, así que piden dirección.
const ADDRESS_REQUIRED: DeliveryType[] = ["Motorizado Express", "Motorizado Delivery"];
// El DNI peruano siempre tiene 8 dígitos — a diferencia de Carné de
// Extranjería/Pasaporte/RUC, que no tienen un formato fijo acá.
const DNI_REGEX = /^\d{8}$/;
const isInvalidDni = (documentType: string, documentNumber: string) =>
  documentType === "DNI" && documentNumber.trim() !== "" && !DNI_REGEX.test(documentNumber.trim());

const emptyForm: CustomerInput = {
  documentType: "DNI",
  documentNumber: "",
  firstName: "",
  paternalSurname: "",
  maternalSurname: "",
  mobile: "",
  department: "",
  province: "",
  district: "",
  deliveryType: "Motorizado Express",
  deliveryMode: null,
  agency: "",
  address: "",
  locationLat: null,
  locationLng: null,
  differentReceiver: false,
  receiverDocumentType: "DNI",
  receiverDocumentNumber: "",
  receiverFirstName: "",
  receiverPaternalSurname: "",
  receiverMaternalSurname: "",
  receiverMobile: "",
};

const AdminCustomers = () => {
  const queryClient = useQueryClient();
  const { data: customers = [], isLoading, isError } = useQuery({ queryKey: ["customers"], queryFn: fetchCustomers });

  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<CustomerInput>(emptyForm);
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  // Búsqueda de un cliente ya registrado (por DNI o nombre, mismo criterio
  // que el buscador del listado de arriba) para autocompletar los datos de
  // quién recepciona, por si esa persona ya es cliente en el sistema.
  const [receiverSearchQuery, setReceiverSearchQuery] = useState("");

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["customers"] });
  const onError = (err: unknown) => toast.error(err instanceof Error ? err.message : "Algo salió mal");

  const createMutation = useMutation({
    mutationFn: createCustomer,
    onSuccess: () => {
      invalidate();
      toast.success("Cliente registrado");
      setIsAdding(false);
      setForm(emptyForm);
    },
    onError,
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: number; data: CustomerInput }) => updateCustomer(id, data),
    onSuccess: () => {
      invalidate();
      toast.success("Cliente actualizado");
      setEditingId(null);
      setForm(emptyForm);
    },
    onError,
  });

  const deleteMutation = useMutation({
    mutationFn: deleteCustomer,
    onSuccess: () => {
      invalidate();
      toast.success("Cliente eliminado");
    },
    onError,
  });

  // Autocompletado de nombres por DNI: se dispara al salir del campo de
  // documento (onBlur), solo para DNI. Si no encuentra nada, limpia los 3
  // campos — si venían llenos de una consulta anterior (para otro DNI),
  // dejarlos puestos sugeriría falsamente que corresponden al número actual.
  const mobileInputRef = useRef<HTMLInputElement>(null);
  const dniLookupMutation = useMutation({
    mutationFn: () => lookupDni(form.documentNumber.trim()),
    onSuccess: (r) => {
      setForm((f) => ({ ...f, firstName: r.firstName, paternalSurname: r.paternalSurname, maternalSurname: r.maternalSurname }));
      mobileInputRef.current?.focus();
    },
    onError: () => {
      toast.error("No se encontró información para ese DNI, complétalo manualmente");
      setForm((f) => ({ ...f, firstName: "", paternalSurname: "", maternalSurname: "" }));
    },
  });
  const handleDocumentNumberBlur = () => {
    if (form.documentType === "DNI" && DNI_REGEX.test(form.documentNumber.trim())) {
      dniLookupMutation.mutate();
    }
  };

  // Mismo autocompletado por DNI, pero para los datos de quién recepciona
  // (cuando es una persona distinta del titular).
  const receiverMobileInputRef = useRef<HTMLInputElement>(null);
  const receiverDniLookupMutation = useMutation({
    mutationFn: () => lookupDni(form.receiverDocumentNumber.trim()),
    onSuccess: (r) => {
      setForm((f) => ({
        ...f,
        receiverFirstName: r.firstName,
        receiverPaternalSurname: r.paternalSurname,
        receiverMaternalSurname: r.maternalSurname,
      }));
      receiverMobileInputRef.current?.focus();
    },
    onError: () => {
      toast.error("No se encontró información para ese DNI, complétalo manualmente");
      setForm((f) => ({ ...f, receiverFirstName: "", receiverPaternalSurname: "", receiverMaternalSurname: "" }));
    },
  });
  const handleReceiverDocumentNumberBlur = () => {
    if (form.receiverDocumentType === "DNI" && DNI_REGEX.test(form.receiverDocumentNumber.trim())) {
      receiverDniLookupMutation.mutate();
    }
  };

  const handleAdd = () => {
    setIsAdding(true);
    setEditingId(null);
    setForm(emptyForm);
    setAttemptedSubmit(false);
    setReceiverSearchQuery("");
  };

  const handlePickReceiver = (c: Customer) => {
    setForm((f) => ({
      ...f,
      receiverDocumentType: c.documentType,
      receiverDocumentNumber: c.documentNumber,
      receiverFirstName: c.firstName,
      receiverPaternalSurname: c.paternalSurname,
      receiverMaternalSurname: c.maternalSurname,
      receiverMobile: c.mobile,
    }));
    setReceiverSearchQuery("");
  };

  const handleEdit = (customer: Customer) => {
    setEditingId(customer.id);
    setIsAdding(false);
    setAttemptedSubmit(false);
    setForm({
      documentType: customer.documentType,
      documentNumber: customer.documentNumber,
      firstName: customer.firstName,
      paternalSurname: customer.paternalSurname,
      maternalSurname: customer.maternalSurname,
      mobile: customer.mobile,
      department: customer.department,
      province: customer.province,
      district: customer.district,
      deliveryType: customer.deliveryType,
      deliveryMode: customer.deliveryMode,
      agency: customer.agency,
      address: customer.address,
      locationLat: customer.locationLat ?? null,
      locationLng: customer.locationLng ?? null,
      differentReceiver: customer.differentReceiver,
      receiverDocumentType: customer.receiverDocumentType || "DNI",
      receiverDocumentNumber: customer.receiverDocumentNumber,
      receiverFirstName: customer.receiverFirstName,
      receiverPaternalSurname: customer.receiverPaternalSurname,
      receiverMaternalSurname: customer.receiverMaternalSurname,
      receiverMobile: customer.receiverMobile,
    });
    setReceiverSearchQuery("");
  };

  const handleCancel = () => {
    setIsAdding(false);
    setEditingId(null);
    setForm(emptyForm);
    setAttemptedSubmit(false);
    setReceiverSearchQuery("");
  };

  // Con DNI, nombres y apellidos se completan solo por la consulta a
  // migo.pe/RENIEC — quedan de solo lectura para que no se desincronicen
  // del documento. Con Carné de Extranjería/Pasaporte/RUC no hay ese
  // servicio, así que siguen editables.
  const isDniDocument = form.documentType === "DNI";
  const isReceiverDniDocument = form.receiverDocumentType === "DNI";
  const needsDeliveryMode = DELIVERY_MODE_REQUIRED.includes(form.deliveryType);
  const needsAgency = AGENCY_REQUIRED.includes(form.deliveryType);
  const needsAddress = ADDRESS_REQUIRED.includes(form.deliveryType);
  // El tipo de delivery se elige al final: no se puede tocar hasta llenar
  // todos los campos anteriores.
  const canPickDeliveryType = Boolean(
    form.documentNumber.trim() && form.firstName.trim() && form.paternalSurname.trim() &&
    form.mobile.trim() && form.department && form.province && form.district.trim()
  );

  const { data: agencies = [] } = useQuery({
    queryKey: ["agencies", form.deliveryType],
    queryFn: () => fetchAgencies(form.deliveryType),
    enabled: needsAgency,
  });

  const REQUIRED_FIELD_LABELS: Record<string, string> = {
    documentNumber: "Número de documento",
    firstName: "Nombres",
    paternalSurname: "Apellido paterno",
    mobile: "Celular",
    department: "Departamento",
    province: "Provincia",
    district: "Distrito",
    deliveryMode: "Vía de envío (terrestre/aéreo)",
    agency: "Sede",
    address: "Dirección",
    receiverDocumentNumber: "Número de documento de quién recepciona",
    receiverFirstName: "Nombres de quién recepciona",
    receiverPaternalSurname: "Apellido paterno de quién recepciona",
    receiverMobile: "Celular de quién recepciona",
  };

  const getMissingFields = () => {
    const missing: string[] = [];
    if (!form.documentNumber.trim()) missing.push("documentNumber");
    if (!form.firstName.trim()) missing.push("firstName");
    if (!form.paternalSurname.trim()) missing.push("paternalSurname");
    if (!form.mobile.trim()) missing.push("mobile");
    if (!form.department) missing.push("department");
    if (!form.province) missing.push("province");
    if (!form.district.trim()) missing.push("district");
    if (needsDeliveryMode && !form.deliveryMode) missing.push("deliveryMode");
    if (needsAgency && !form.agency.trim()) missing.push("agency");
    if (needsAddress && !form.address.trim()) missing.push("address");
    if (form.differentReceiver) {
      if (!form.receiverDocumentNumber.trim()) missing.push("receiverDocumentNumber");
      if (!form.receiverFirstName.trim()) missing.push("receiverFirstName");
      if (!form.receiverPaternalSurname.trim()) missing.push("receiverPaternalSurname");
      if (!form.receiverMobile.trim()) missing.push("receiverMobile");
    }
    return missing;
  };

  const missingFields = attemptedSubmit ? getMissingFields() : [];
  const hasError = (field: string) =>
    missingFields.includes(field) ||
    (attemptedSubmit && field === "documentNumber" && isInvalidDni(form.documentType, form.documentNumber)) ||
    (attemptedSubmit && field === "receiverDocumentNumber" && isInvalidDni(form.receiverDocumentType, form.receiverDocumentNumber));

  const handleSave = () => {
    const missing = getMissingFields();
    if (missing.length > 0) {
      setAttemptedSubmit(true);
      toast.error(`Faltan campos obligatorios: ${missing.map((f) => REQUIRED_FIELD_LABELS[f]).join(", ")}`);
      return;
    }
    if (isInvalidDni(form.documentType, form.documentNumber)) {
      setAttemptedSubmit(true);
      toast.error("El DNI debe tener 8 dígitos");
      return;
    }
    if (form.differentReceiver && isInvalidDni(form.receiverDocumentType, form.receiverDocumentNumber)) {
      setAttemptedSubmit(true);
      toast.error("El DNI de quién recepciona debe tener 8 dígitos");
      return;
    }
    const payload: CustomerInput = {
      ...form,
      deliveryMode: needsDeliveryMode ? form.deliveryMode : null,
      agency: needsAgency ? form.agency.trim() : "",
      address: needsAddress ? form.address.trim() : "",
      locationLat: needsAddress ? form.locationLat : null,
      locationLng: needsAddress ? form.locationLng : null,
      receiverDocumentType: form.differentReceiver ? form.receiverDocumentType : "",
      receiverDocumentNumber: form.differentReceiver ? form.receiverDocumentNumber.trim() : "",
      receiverFirstName: form.differentReceiver ? form.receiverFirstName.trim() : "",
      receiverPaternalSurname: form.differentReceiver ? form.receiverPaternalSurname.trim() : "",
      receiverMaternalSurname: form.differentReceiver ? form.receiverMaternalSurname.trim() : "",
      receiverMobile: form.differentReceiver ? form.receiverMobile.trim() : "",
    };

    if (editingId !== null) {
      updateMutation.mutate({ id: editingId, data: payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const handleDelete = (customer: Customer) => {
    if (!confirm(`¿Eliminar al cliente "${customer.firstName} ${customer.paternalSurname}"?`)) return;
    deleteMutation.mutate(customer.id);
  };

  const provinces = form.department ? PERU_LOCATIONS[form.department] ?? [] : [];
  const availableDeliveryTypes = DELIVERY_TYPES.filter(
    (t) => isLimaMetroProvince(form.province) || !LIMA_ONLY_DELIVERY_TYPES.includes(t) || t === form.deliveryType
  );
  const deliveryTypeLabel = useDeliveryTypeLabel();

  const { data: districts = [] } = useQuery({
    queryKey: ["districts", form.province],
    queryFn: () => fetchDistricts(form.province),
    enabled: !!form.province,
  });

  const addDistrictMutation = useMutation({
    mutationFn: (n: string) => createDistrict(form.province, n),
    onSuccess: (district) => {
      queryClient.invalidateQueries({ queryKey: ["districts", form.province] });
      setForm((prev) => ({ ...prev, district: district.name }));
    },
    onError,
  });

  const handleAddDistrict = () => {
    const n = prompt(`Nuevo distrito en ${form.province}:`)?.trim();
    if (n) addDistrictMutation.mutate(n);
  };

  const receiverSearchResults = receiverSearchQuery.trim()
    ? customers.filter((c) => matchesCustomer(c, receiverSearchQuery)).slice(0, 8)
    : [];

  const filteredCustomers = customers.filter((c) => matchesCustomer(c, query));
  const totalPages = Math.max(1, Math.ceil(filteredCustomers.length / PAGE_SIZE));
  const pageCustomers = filteredCustomers.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const handleQueryChange = (value: string) => {
    setQuery(value);
    setPage(1);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => handleQueryChange(e.target.value)}
            placeholder="Buscar por código, documento, nombre, celular..."
            className="pl-9"
          />
        </div>
        <Button onClick={handleAdd} className="gap-2">
          <Plus className="w-4 h-4" /> Agregar cliente
        </Button>
      </div>

      {(isAdding || editingId !== null) && (
        <div className="mb-8 p-6 border border-border rounded-lg bg-card">
          {editingId !== null ? (
            <span className="inline-block mb-3 px-3 py-1.5 rounded-md bg-primary/10 text-primary font-semibold text-sm tracking-wide">
              Código de cliente: #{editingId}
            </span>
          ) : (
            <span className="inline-block mb-3 px-3 py-1.5 rounded-md bg-muted text-muted-foreground text-sm">
              El código de cliente se asigna automáticamente al guardar
            </span>
          )}
          <h2 className="text-lg font-medium mb-4" style={{ fontFamily: "var(--font-display)" }}>
            {editingId !== null ? "Editar cliente" : "Nuevo cliente"}
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            <div>
              <label className="text-sm text-muted-foreground mb-1 block">Tipo de documento *</label>
              <select
                value={form.documentType}
                onChange={(e) => setForm({ ...form, documentType: e.target.value })}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              >
                {DOCUMENT_TYPES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={errorLabelClass(hasError("documentNumber"))}>Número de documento *</label>
              <Input
                value={form.documentNumber}
                onChange={(e) => setForm({ ...form, documentNumber: e.target.value })}
                onBlur={handleDocumentNumberBlur}
                placeholder="12345678"
                className={errorInputClass(hasError("documentNumber"))}
              />
            </div>
            <div>
              <label className={errorLabelClass(hasError("firstName"))}>Nombres *</label>
              <Input
                value={form.firstName}
                onChange={(e) => setForm({ ...form, firstName: e.target.value })}
                readOnly={isDniDocument}
                placeholder="María José"
                className={cn(errorInputClass(hasError("firstName")), isDniDocument && "bg-muted/50 cursor-not-allowed")}
              />
            </div>
            <div>
              <label className={errorLabelClass(hasError("paternalSurname"))}>Apellido paterno *</label>
              <Input
                value={form.paternalSurname}
                onChange={(e) => setForm({ ...form, paternalSurname: e.target.value })}
                readOnly={isDniDocument}
                placeholder="García"
                className={cn(errorInputClass(hasError("paternalSurname")), isDniDocument && "bg-muted/50 cursor-not-allowed")}
              />
            </div>
            <div>
              <label className="text-sm text-muted-foreground mb-1 block">Apellido materno</label>
              <Input
                value={form.maternalSurname}
                onChange={(e) => setForm({ ...form, maternalSurname: e.target.value })}
                readOnly={isDniDocument}
                placeholder="López"
                className={cn(isDniDocument && "bg-muted/50 cursor-not-allowed")}
              />
              {isDniDocument && (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" /> Se completan automáticamente al ingresar el DNI.
                </p>
              )}
            </div>
            <div>
              <label className={errorLabelClass(hasError("mobile"))}>Celular *</label>
              <Input
                ref={mobileInputRef}
                value={form.mobile}
                onChange={(e) => setForm({ ...form, mobile: e.target.value.replace(/\D/g, "").slice(0, 9) })}
                placeholder="987654321"
                inputMode="numeric"
                maxLength={9}
                className={errorInputClass(hasError("mobile"))}
              />
            </div>
            <div>
              <label className="text-sm text-muted-foreground mb-1 block">País</label>
              <Input value="Perú" disabled />
            </div>

            <div className="md:col-span-3 pt-2 border-t border-border">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.differentReceiver}
                  onChange={(e) => setForm({ ...form, differentReceiver: e.target.checked })}
                  className="w-4 h-4 rounded border-input"
                />
                ¿Otra persona recepcionará el envío?
              </label>
            </div>
            {form.differentReceiver && (
              <>
                <div className="md:col-span-3 relative">
                  <label className="text-sm text-muted-foreground mb-1 block">
                    Buscar cliente ya registrado (por DNI o nombre) para autocompletar
                  </label>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                    <Input
                      value={receiverSearchQuery}
                      onChange={(e) => setReceiverSearchQuery(e.target.value)}
                      placeholder="DNI o nombre de quién recepciona..."
                      className="pl-9"
                    />
                  </div>
                  {receiverSearchQuery.trim() && (
                    <div className="absolute z-10 mt-1 w-full max-h-56 overflow-y-auto rounded-md border border-border bg-card shadow-md">
                      {receiverSearchResults.length === 0 ? (
                        <p className="px-3 py-2 text-sm text-muted-foreground">Ningún cliente coincide.</p>
                      ) : (
                        receiverSearchResults.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => handlePickReceiver(c)}
                            className="w-full text-left px-3 py-2 text-sm hover:bg-muted/50 transition-colors border-b border-border last:border-0"
                          >
                            <span className="font-medium">{c.firstName} {c.paternalSurname} {c.maternalSurname}</span>
                            <span className="text-muted-foreground"> · {c.documentType} {c.documentNumber} · {c.mobile}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
                <div>
                  <label className="text-sm text-muted-foreground mb-1 block">Tipo de documento de quién recepciona</label>
                  <select
                    value={form.receiverDocumentType}
                    onChange={(e) => setForm({ ...form, receiverDocumentType: e.target.value })}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                  >
                    {DOCUMENT_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={errorLabelClass(hasError("receiverDocumentNumber"))}>Número de documento de quién recepciona *</label>
                  <Input
                    value={form.receiverDocumentNumber}
                    onChange={(e) => setForm({ ...form, receiverDocumentNumber: e.target.value })}
                    onBlur={handleReceiverDocumentNumberBlur}
                    placeholder="12345678"
                    className={errorInputClass(hasError("receiverDocumentNumber"))}
                  />
                </div>
                <div>
                  <label className={errorLabelClass(hasError("receiverFirstName"))}>Nombres de quién recepciona *</label>
                  <Input
                    value={form.receiverFirstName}
                    onChange={(e) => setForm({ ...form, receiverFirstName: e.target.value })}
                    readOnly={isReceiverDniDocument}
                    placeholder="Juan Carlos"
                    className={cn(errorInputClass(hasError("receiverFirstName")), isReceiverDniDocument && "bg-muted/50 cursor-not-allowed")}
                  />
                </div>
                <div>
                  <label className={errorLabelClass(hasError("receiverPaternalSurname"))}>Apellido paterno de quién recepciona *</label>
                  <Input
                    value={form.receiverPaternalSurname}
                    onChange={(e) => setForm({ ...form, receiverPaternalSurname: e.target.value })}
                    readOnly={isReceiverDniDocument}
                    placeholder="Pérez"
                    className={cn(errorInputClass(hasError("receiverPaternalSurname")), isReceiverDniDocument && "bg-muted/50 cursor-not-allowed")}
                  />
                </div>
                <div>
                  <label className="text-sm text-muted-foreground mb-1 block">Apellido materno de quién recepciona</label>
                  <Input
                    value={form.receiverMaternalSurname}
                    onChange={(e) => setForm({ ...form, receiverMaternalSurname: e.target.value })}
                    readOnly={isReceiverDniDocument}
                    placeholder="Ramos"
                    className={cn(isReceiverDniDocument && "bg-muted/50 cursor-not-allowed")}
                  />
                  {isReceiverDniDocument && (
                    <p className="mt-1.5 flex items-start gap-1.5 text-xs text-muted-foreground">
                      <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" /> Se completan automáticamente al ingresar el DNI.
                    </p>
                  )}
                </div>
                <div>
                  <label className={errorLabelClass(hasError("receiverMobile"))}>Celular de quién recepciona *</label>
                  <Input
                    ref={receiverMobileInputRef}
                    value={form.receiverMobile}
                    onChange={(e) => setForm({ ...form, receiverMobile: e.target.value.replace(/\D/g, "").slice(0, 9) })}
                    placeholder="987654321"
                    inputMode="numeric"
                    maxLength={9}
                    className={errorInputClass(hasError("receiverMobile"))}
                  />
                </div>
              </>
            )}
            <div>
              <label className={errorLabelClass(hasError("department"))}>Departamento *</label>
              <select
                value={form.department}
                onChange={(e) => setForm({ ...form, department: e.target.value, province: "" })}
                className={cn(
                  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  errorInputClass(hasError("department"))
                )}
              >
                <option value="">Selecciona...</option>
                {PERU_DEPARTMENTS.map((d) => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={errorLabelClass(hasError("province"))}>Provincia *</label>
              <select
                value={form.province}
                onChange={(e) => {
                  const province = e.target.value;
                  const resetDeliveryType = !isLimaMetroProvince(province) && LIMA_ONLY_DELIVERY_TYPES.includes(form.deliveryType);
                  setForm({
                    ...form,
                    province,
                    district: "",
                    deliveryType: resetDeliveryType ? "Shalom" : form.deliveryType,
                    deliveryMode: resetDeliveryType ? "Terrestre" : form.deliveryMode,
                  });
                }}
                disabled={!form.department}
                className={cn(
                  "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
                  errorInputClass(hasError("province"))
                )}
              >
                <option value="">Selecciona...</option>
                {provinces.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={errorLabelClass(hasError("district"))}>Distrito *</label>
              <div className="flex gap-2">
                <select
                  value={form.district}
                  onChange={(e) => setForm({ ...form, district: e.target.value })}
                  disabled={!form.province}
                  className={cn(
                    "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
                    errorInputClass(hasError("district"))
                  )}
                >
                  <option value="">{form.province ? "Selecciona..." : "Elige antes la provincia"}</option>
                  {districts.map((d) => (
                    <option key={d.id} value={d.name}>{d.name}</option>
                  ))}
                </select>
                <Button type="button" variant="outline" size="icon" onClick={handleAddDistrict} disabled={!form.province} className="shrink-0" title="Agregar distrito nuevo">
                  <Plus className="w-4 h-4" />
                </Button>
              </div>
            </div>
            <div>
              <label className="text-sm text-muted-foreground mb-1 block">
                Tipo de delivery *
                {!canPickDeliveryType && (
                  <span className="text-xs font-normal text-destructive"> — completa los datos anteriores primero</span>
                )}
              </label>
              <select
                value={form.deliveryType}
                disabled={!canPickDeliveryType}
                onChange={(e) => {
                  const deliveryType = e.target.value as DeliveryType;
                  setForm({
                    ...form,
                    deliveryType,
                    deliveryMode: DELIVERY_MODE_REQUIRED.includes(deliveryType) ? form.deliveryMode ?? "Terrestre" : null,
                  });
                }}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {availableDeliveryTypes.map((t) => (
                  <option key={t} value={t}>{deliveryTypeLabel(t)}</option>
                ))}
              </select>
              {form.province && !isLimaMetroProvince(form.province) && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  Fuera de Lima o Callao solo hay envío por agencia (Shalom, Olva o Marvisur).
                </p>
              )}
              {form.deliveryType === "Motorizado Express" && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  Para saber el costo de tu envío, cotiza indicando tu ubicación actual.
                </p>
              )}
              {form.deliveryType === "Motorizado Delivery" && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  Entregas al día siguiente en el rango horario de 11:00 AM a 9:00 PM. Envía tu ubicación actual.
                </p>
              )}
              {form.deliveryType === "Motorizado Cliente" && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  El cliente envía su propio motorizado a recoger el pedido en el punto de atención en Lima — no hace falta dirección de entrega.
                </p>
              )}
            </div>
            {needsAddress && (
              <div className="md:col-span-3">
                <label className={errorLabelClass(hasError("address"))}>Dirección de entrega *</label>
                <Input
                  value={form.address}
                  onChange={(e) => setForm({ ...form, address: e.target.value })}
                  placeholder="Av. / Jr. / Calle, número, referencia..."
                  className={errorInputClass(hasError("address"))}
                />
              </div>
            )}
            {needsAddress && (
              <div className="md:col-span-3">
                <label className="text-sm text-muted-foreground mb-1 block">
                  Ubicación GPS (opcional) — se captura sola cuando el cliente se registra desde el link público; acá
                  se puede corregir a mano.
                </label>
                <div className="flex flex-wrap items-center gap-3">
                  <Input
                    type="number"
                    step="any"
                    value={form.locationLat ?? ""}
                    onChange={(e) => setForm({ ...form, locationLat: e.target.value === "" ? null : Number(e.target.value) })}
                    placeholder="Latitud"
                    className="w-40"
                  />
                  <Input
                    type="number"
                    step="any"
                    value={form.locationLng ?? ""}
                    onChange={(e) => setForm({ ...form, locationLng: e.target.value === "" ? null : Number(e.target.value) })}
                    placeholder="Longitud"
                    className="w-40"
                  />
                  {form.locationLat != null && form.locationLng != null && (
                    <a
                      href={`https://www.google.com/maps?q=${form.locationLat},${form.locationLng}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-sm text-primary hover:underline inline-flex items-center gap-1"
                    >
                      <MapPin className="w-3.5 h-3.5" /> Ver en Google Maps
                    </a>
                  )}
                </div>
              </div>
            )}
            {needsDeliveryMode && (
              <div>
                <label className={errorLabelClass(hasError("deliveryMode"))}>Vía de envío *</label>
                <div className="flex gap-2 h-10 items-center">
                  {DELIVERY_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setForm({ ...form, deliveryMode: mode })}
                      className={cn(
                        "px-4 py-2 rounded-md border text-sm transition-colors",
                        form.deliveryMode === mode
                          ? "border-primary bg-primary/10 text-foreground"
                          : hasError("deliveryMode")
                          ? "border-destructive text-muted-foreground"
                          : "border-input text-muted-foreground hover:border-muted-foreground/50"
                      )}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {needsAgency && (
              <div className="md:col-span-3">
                <AgencyPicker
                  agencies={agencies}
                  value={form.agency}
                  onChange={(agency) => setForm({ ...form, agency })}
                  hasError={hasError("agency")}
                  province={form.province}
                  district={form.district}
                />
              </div>
            )}
          </div>
          <div className="flex gap-3">
            <Button onClick={handleSave} className="gap-2"><Save className="w-4 h-4" /> Guardar</Button>
            <Button variant="outline" onClick={handleCancel} className="gap-2"><X className="w-4 h-4" /> Cancelar</Button>
          </div>
        </div>
      )}

      <div className="border border-border rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="border-b border-border bg-muted/30">
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Código</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Documento</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Nombre</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Celular</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Ubicación</th>
                <th className="text-left text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Delivery</th>
                <th className="text-right text-xs uppercase tracking-widest text-muted-foreground py-3 px-4">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {pageCustomers.map((customer) => (
                <tr key={customer.id} className="border-b border-border last:border-0 hover:bg-muted/10 transition-colors">
                  <td className="py-3 px-4 text-sm font-medium text-primary">#{customer.id}</td>
                  <td className="py-3 px-4 text-sm">
                    <div className="text-muted-foreground text-xs">{customer.documentType}</div>
                    {customer.documentNumber}
                  </td>
                  <td className="py-3 px-4 font-medium">
                    {customer.firstName} {customer.paternalSurname} {customer.maternalSurname}
                  </td>
                  <td className="py-3 px-4 text-muted-foreground text-sm">{customer.mobile}</td>
                  <td className="py-3 px-4 text-muted-foreground text-sm">{customer.district}, {customer.province}, {customer.department}</td>
                  <td className="py-3 px-4 text-muted-foreground text-sm">
                    {deliveryTypeLabel(customer.deliveryType)}
                    {customer.deliveryMode && <span> ({customer.deliveryMode})</span>}
                    {customer.agency && <div className="text-xs">Sede: {customer.agency}</div>}
                    {customer.address && <div className="text-xs">Dirección: {customer.address}</div>}
                    {customer.locationLat != null && customer.locationLng != null && (
                      <div className="text-xs">
                        <a
                          href={`https://www.google.com/maps?q=${customer.locationLat},${customer.locationLng}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary hover:underline inline-flex items-center gap-1"
                        >
                          <MapPin className="w-3 h-3" /> Ver ubicación GPS
                        </a>
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4">
                    <div className="flex gap-2 justify-end">
                      <Button variant="ghost" size="icon" onClick={() => handleEdit(customer)}>
                        <Pencil className="w-4 h-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => handleDelete(customer)} className="text-destructive hover:text-destructive">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {isLoading && (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-muted-foreground">Cargando clientes...</td>
                </tr>
              )}
              {isError && (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-destructive">No se pudo conectar con la API.</td>
                </tr>
              )}
              {!isLoading && !isError && filteredCustomers.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-muted-foreground">
                    {customers.length === 0 ? "No hay clientes registrados." : "Ningún cliente coincide con la búsqueda."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
    </div>
  );
};

export default AdminCustomers;
