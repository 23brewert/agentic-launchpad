package capacity

import (
	"context"
	"sort"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

const defaultClassAnnotation = "storageclass.kubernetes.io/is-default-class"

// storage fills StorageClasses: requested and bound claim sizes, backend
// free space where the driver publishes it, and measured fill from Prometheus.
func (c *Collector) storage(ctx context.Context, out *Capacity) {
	classes, err := c.Client.StorageV1().StorageClasses().List(ctx, metav1.ListOptions{})
	if err != nil {
		out.Warnings = append(out.Warnings, "storageclasses: "+err.Error())
		return
	}
	byName := map[string]*StorageClass{}
	defaultClass := ""
	for _, sc := range classes.Items {
		s := &StorageClass{Name: sc.Name, Provisioner: sc.Provisioner, Default: sc.Annotations[defaultClassAnnotation] == "true"}
		if s.Default {
			defaultClass = sc.Name
		}
		byName[sc.Name] = s
	}

	pvcs, err := c.Client.CoreV1().PersistentVolumeClaims("").List(ctx, metav1.ListOptions{})
	if err != nil {
		out.Warnings = append(out.Warnings, "persistentvolumeclaims: "+err.Error())
		pvcs = &corev1.PersistentVolumeClaimList{}
	}
	claimClass := map[string]string{} // namespace/name -> class
	for _, pvc := range pvcs.Items {
		class := defaultClass
		if pvc.Spec.StorageClassName != nil {
			class = *pvc.Spec.StorageClassName
		}
		s, ok := byName[class]
		if !ok {
			continue
		}
		claimClass[pvc.Namespace+"/"+pvc.Name] = class
		s.Claims++
		if q, ok := pvc.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
			s.Requested += q.Value()
		}
		switch pvc.Status.Phase {
		case corev1.ClaimBound:
			if q, ok := pvc.Status.Capacity[corev1.ResourceStorage]; ok {
				s.Bound += q.Value()
			}
		case corev1.ClaimPending:
			s.PendingClaims++
		}
	}

	// CSIStorageCapacity: free space per topology segment, published by any
	// CSI driver with storageCapacity enabled.
	caps, err := c.Client.StorageV1().CSIStorageCapacities("").List(ctx, metav1.ListOptions{})
	if err == nil {
		for _, cap := range caps.Items {
			s, ok := byName[cap.StorageClassName]
			if !ok || cap.Capacity == nil {
				continue
			}
			v := cap.Capacity.Value()
			if s.Available != nil {
				v += *s.Available
			}
			s.Available = &v
			s.BackendSource = "csistoragecapacity"
		}
	} else if !optional(err) {
		out.Warnings = append(out.Warnings, "csistoragecapacities: "+err.Error())
	}

	// Longhorn does not publish CSIStorageCapacity; read its node disks.
	if total, available, ok := c.longhorn(ctx); ok {
		for _, s := range byName {
			if s.Provisioner == LonghornProvisioner && s.BackendSource == "" {
				t, a := total, available
				s.BackendCapacity, s.Available, s.BackendSource = &t, &a, "longhorn"
			}
		}
	}

	if c.Prometheus != nil {
		samples, err := c.Prometheus.Vector(ctx, "sum by (namespace, persistentvolumeclaim) (kubelet_volume_stats_used_bytes)")
		if err != nil {
			out.Warnings = append(out.Warnings, "prometheus volume stats: "+err.Error())
		} else {
			for _, sm := range samples {
				class, ok := claimClass[sm.Labels["namespace"]+"/"+sm.Labels["persistentvolumeclaim"]]
				if !ok {
					continue
				}
				s := byName[class]
				v := int64(sm.Value)
				if s.Used != nil {
					v += *s.Used
				}
				s.Used = &v
			}
			out.Source = SourcePrometheus
		}
	}

	names := make([]string, 0, len(byName))
	for name := range byName {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		out.StorageClasses = append(out.StorageClasses, *byName[name])
	}
}

// longhorn sums schedulable disk space over Longhorn nodes: the maximum minus
// what is reserved, and what is still available. Longhorn may overprovision;
// these are physical figures.
func (c *Collector) longhorn(ctx context.Context) (total, available int64, ok bool) {
	if c.Dynamic == nil {
		return 0, 0, false
	}
	list, err := c.Dynamic.Resource(longhornNodeGVR).Namespace("longhorn-system").List(ctx, metav1.ListOptions{})
	if err != nil || len(list.Items) == 0 {
		return 0, 0, false
	}
	for _, node := range list.Items {
		disks, _, _ := unstructured.NestedMap(node.Object, "spec", "disks")
		statuses, _, _ := unstructured.NestedMap(node.Object, "status", "diskStatus")
		for id, raw := range statuses {
			st, _ := raw.(map[string]any)
			maximum := number(st["storageMaximum"])
			avail := number(st["storageAvailable"])
			var reserved int64
			if d, ok := disks[id].(map[string]any); ok {
				if allow, ok := d["allowScheduling"].(bool); ok && !allow {
					continue
				}
				reserved = number(d["storageReserved"])
			}
			total += max(maximum-reserved, 0)
			available += max(avail-reserved, 0)
		}
	}
	return total, available, true
}

func number(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case float64:
		return int64(n)
	case string:
		if q, err := resource.ParseQuantity(n); err == nil {
			return q.Value()
		}
	}
	return 0
}
